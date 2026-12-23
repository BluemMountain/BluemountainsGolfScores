"use server";

import prisma from "@/lib/db";
import { revalidatePath } from "next/cache";
import { GoogleGenerativeAI } from "@google/generative-ai";

/* --- Member Actions --- */

export async function getMembers() {
    try {
        const members = await prisma.member.findMany({
            orderBy: { name: "asc" },
        });

        // Ensure "박청산" is always at the top
        return members.sort((a, b) => {
            if (a.name === "박청산") return -1;
            if (b.name === "박청산") return 1;
            return a.name.localeCompare(b.name, 'ko');
        });
    } catch (error) {
        console.error("Error in getMembers:", error);
        throw error;
    }
}

export async function createMember(name: string, role: string = "MEMBER", handicap: number = 0.0, note?: string) {
    const member = await prisma.member.create({
        data: { name, role, handicap, note },
    });
    revalidatePath("/admin");
    return member;
}

export async function updateMember(id: string, name: string, note?: string) {
    const member = await prisma.member.update({
        where: { id },
        data: { name, note },
    });

    await recalculateMemberHandicap(id);

    revalidatePath("/");
    revalidatePath("/rounds");
    revalidatePath("/admin");
    return member;
}

export async function recalculateMemberHandicap(memberId: string) {
    const scores = await prisma.score.findMany({
        where: { memberId },
    });

    if (scores.length === 0) return;

    const average = scores.reduce((sum, s) => sum + s.score, 0) / scores.length;
    const handicap = Math.max(0, average - 72);

    await prisma.member.update({
        where: { id: memberId },
        data: { handicap },
    });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/* --- AI Image Analysis --- */

export async function analyzeScoreImage(base64Image: string) {
    // Priority to gemini-1.5-flash as requested by the user
    const modelNames = ["gemini-1.5-flash", "gemini-2.0-flash", "gemini-1.5-flash-latest"];
    const maxAttemptsPerModel = 2;

    for (const modelName of modelNames) {
        let attempts = 0;
        while (attempts < maxAttemptsPerModel) {
            try {
                const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY;
                if (!apiKey) return { success: false, error: "GOOGLE_GENERATIVE_AI_API_KEY 가 설정되지 않았습니다." };

                const genAI = new GoogleGenerativeAI(apiKey);
                const model = genAI.getGenerativeModel({ model: modelName });

                // Detect MIME type and extract clean base64 data
                let mimeType = "image/jpeg";
                let data = base64Image;

                if (base64Image.startsWith("data:")) {
                    const match = base64Image.match(/^data:([^;]+);base64,(.+)$/);
                    if (match) {
                        mimeType = match[1];
                        data = match[2];
                    }
                }

                const prompt = `
                이 이미지는 골프 라운딩 스코어카드입니다. 
                이미지에 보이는 참가자의 이름과 점수를 추출해주세요.
                다른 설명은 생략하고 오직 JSON 데이터만 응답하세요.
                
                {
                  "date": "YYYY-MM-DD",
                  "course": "골프장 이름",
                  "results": [
                    { 
                      "name": "이름", 
                      "score": 전체점수(숫자),
                      "frontScore": 전반(Out)점수(숫자, 없을시 null),
                      "backScore": 후반(In)점수(숫자, 없을시 null)
                    }
                  ]
                }
                
                - 날짜가 이미지에 없다면 오늘 날짜인 "${new Date().toISOString().split('T')[0]}"를 기본값으로 하세요.
                - 점수는 '총계', 'Total', '합계', '스코어' 등에 해당하는 숫자를 추출해 "score"에 넣으세요.
                - 전반/후반 점수가 보인다면 "frontScore"와 "backScore"에 각각 넣으세요.
                `;

                const result = await model.generateContent([
                    {
                        inlineData: {
                            data,
                            mimeType,
                        },
                    },
                    { text: prompt },
                ]);

                const response = await result.response;
                const text = response.text();

                const jsonMatch = text.match(/\{[\s\S]*\}/);
                if (!jsonMatch) {
                    throw new Error("FORMAT_ERROR");
                }

                const parsed = JSON.parse(jsonMatch[0]);
                console.log(`AI Success with ${modelName}:`, parsed);
                return { success: true, data: parsed };

            } catch (error: any) {
                attempts++;
                const errorMessage = error.message || "";

                // If quota error, wait and retry THIS model
                if ((errorMessage.includes("429") || errorMessage.includes("quota")) && attempts < maxAttemptsPerModel) {
                    const waitTime = attempts * 5000;
                    console.log(`Quota limit for ${modelName}. Waiting ${waitTime}ms...`);
                    await sleep(waitTime);
                    continue;
                }

                // If 404 or exhausted 429 retries, try NEXT model
                console.warn(`Model ${modelName} failed, attempting next model...`, errorMessage);
                break;
            }
        }
    }

    return {
        success: false,
        error: "구글 AI 서버가 매우 혼잡합니다. 잠시 후 다시 시도하시거나 직접 입력을 부탁드립니다. (사진의 점수는 정상입니다!)"
    };
}

/* --- Round Actions --- */

export async function getRounds() {
    try {
        return await prisma.round.findMany({
            include: {
                scores: {
                    include: {
                        member: true,
                    },
                },
            },
            orderBy: { roundNumber: "desc" },
        });
    } catch (error) {
        console.error("Error in getRounds:", error);
        throw error;
    }
}

export async function updateRoundInfo(
    roundId: string,
    date: Date,
    course: string,
    scores: { scoreId: string; score: number; frontScore?: number | null; backScore?: number | null }[],
    comment?: string | null
) {
    try {
        // 1. Update Round metadata
        await prisma.round.update({
            where: { id: roundId },
            data: {
                date,
                course,
                ...(comment !== undefined ? { comment: comment?.trim() || null } : {}),
            }
        });

        // 2. Update individual scores and identify affected members
        const affectedMemberIds = new Set<string>();

        for (const s of scores) {
            const updatedScore = await prisma.score.update({
                where: { id: s.scoreId },
                data: {
                    score: s.score,
                    frontScore: s.frontScore,
                    backScore: s.backScore
                },
                select: { memberId: true }
            });
            affectedMemberIds.add(updatedScore.memberId);
        }

        // 3. Recalculate handicaps for all affected members
        for (const memberId of affectedMemberIds) {
            await recalculateMemberHandicap(memberId);
        }

        revalidatePath("/");
        revalidatePath("/rounds");
        revalidatePath("/admin");
    } catch (error) {
        console.error("Error in updateRoundInfo:", error);
        throw error;
    }
}

export async function createRound(
    date: Date,
    course: string,
    scoresData: { memberId?: string; name?: string; score: number; frontScore?: number | null; backScore?: number | null }[],
    comment?: string | null
) {
    // Process scores and create/find members if needed
    const finalizedScores = await Promise.all(
        scoresData.map(async (item) => {
            let memberId = item.memberId;

            if (!memberId && item.name) {
                // Find existing member by exact name or create new one
                let member = await prisma.member.findFirst({
                    where: { name: item.name },
                });

                if (!member) {
                    member = await prisma.member.create({
                        data: { name: item.name, role: "MEMBER", handicap: 0.0 },
                    });
                }
                memberId = member.id;
            }

            return {
                memberId: memberId as string,
                score: item.score,
                frontScore: item.frontScore,
                backScore: item.backScore,
            };
        })
    );

    // Filter out items without a valid memberId (should not happen with logic above)
    const validScores = finalizedScores.filter(s => s.memberId);

    const round = await prisma.round.create({
        data: {
            date,
            course,
            comment: comment?.trim() || null,
            scores: {
                create: validScores,
            },
        },
    });

    // Re-numbering all rounds by date
    const allRounds = await prisma.round.findMany({
        orderBy: { date: "asc" },
    });

    for (let i = 0; i < allRounds.length; i++) {
        await prisma.round.update({
            where: { id: allRounds[i].id },
            data: { roundNumber: i + 1 },
        });
    }

    revalidatePath("/");
    revalidatePath("/rounds");
    revalidatePath("/admin");

    // Recalculate handicaps for all involved members
    await Promise.all(validScores.map(s => recalculateMemberHandicap(s.memberId)));

    return round;
}

export async function deleteRound(roundId: string) {
    // Get scores to know which members' handicaps to update
    const roundScores = await prisma.score.findMany({
        where: { roundId },
    });
    const memberIds = roundScores.map(s => s.memberId);

    await prisma.score.deleteMany({
        where: { roundId },
    });

    await prisma.round.delete({
        where: { id: roundId },
    });

    // Re-numbering all rounds by date
    const allRounds = await prisma.round.findMany({
        orderBy: { date: "asc" },
    });

    for (let i = 0; i < allRounds.length; i++) {
        await prisma.round.update({
            where: { id: allRounds[i].id },
            data: { roundNumber: i + 1 },
        });
    }

    // Recalculate handicaps
    await Promise.all(memberIds.map(id => recalculateMemberHandicap(id)));

    revalidatePath("/");
    revalidatePath("/rounds");
    revalidatePath("/admin");
}

export async function deleteMember(memberId: string) {
    // Delete all scores associated with this member first
    await prisma.score.deleteMany({
        where: { memberId },
    });

    await prisma.member.delete({
        where: { id: memberId },
    });

    revalidatePath("/");
    revalidatePath("/rounds");
    revalidatePath("/admin");
}

/* --- Stats Actions --- */

export async function getDashboardStats() {
    try {
        const totalRounds = await prisma.round.count();
        
        // 1. "박청산" 멤버 찾기
        const cheongsan = await prisma.member.findFirst({
            where: { name: "박청산" }
        });

        if (!cheongsan) {
            return {
                totalRounds,
                totalRounds2026: 0,
                totalRounds2025: 0,
                averageScore: "0.0",
                averageScore2026: "0.0",
                averageScore2025: "0.0",
                bestScore: "-",
                bestScore2026: "-",
                bestScore2025: "-",
                bestScoreDetails: null,
                bestScoreDetails2026: null,
                bestScoreDetails2025: null
            };
        }

        // 2. 박청산의 모든 스코어 조회
        const allScores = await prisma.score.findMany({
            where: { memberId: cheongsan.id },
            include: { round: true }
        });

        if (allScores.length === 0) {
            return {
                totalRounds,
                totalRounds2026: 0,
                totalRounds2025: 0,
                averageScore: "0.0",
                averageScore2026: "0.0",
                averageScore2025: "0.0",
                bestScore: "-",
                bestScore2026: "-",
                bestScore2025: "-",
                bestScoreDetails: null,
                bestScoreDetails2026: null,
                bestScoreDetails2025: null
            };
        }

        // 3. 연도별 데이터 필터링 (2025, 2026)
        const scores2026 = allScores.filter(s => new Date(s.round.date).getFullYear() === 2026);
        const scores2025 = allScores.filter(s => new Date(s.round.date).getFullYear() === 2025);

        // 4. 평균 스코어 계산
        const average = allScores.reduce((sum, s) => sum + s.score, 0) / allScores.length;
        
        const average2026 = scores2026.length > 0
            ? scores2026.reduce((sum, s) => sum + s.score, 0) / scores2026.length
            : 0;
            
        const average2025 = scores2025.length > 0
            ? scores2025.reduce((sum, s) => sum + s.score, 0) / scores2025.length
            : 0;

        // 5. 최고 기록(최저 타수) 찾기 - 9홀(60타 미만) 제외
        const fullScores = allScores.filter(s => s.score >= 60);
        const fullScores2026 = scores2026.filter(s => s.score >= 60);
        const fullScores2025 = scores2025.filter(s => s.score >= 60);

        let bestScoreRecord = null;
        if (fullScores.length > 0) {
            bestScoreRecord = fullScores.reduce((prev, curr) => (prev.score < curr.score ? prev : curr));
        }

        let bestScoreRecord2026 = null;
        if (fullScores2026.length > 0) {
            bestScoreRecord2026 = fullScores2026.reduce((prev, curr) => (prev.score < curr.score ? prev : curr));
        }
        
        let bestScoreRecord2025 = null;
        if (fullScores2025.length > 0) {
            bestScoreRecord2025 = fullScores2025.reduce((prev, curr) => (prev.score < curr.score ? prev : curr));
        }

        return {
            totalRounds,
            totalRounds2026: scores2026.length,
            totalRounds2025: scores2025.length,
            averageScore: average.toFixed(1),
            averageScore2026: average2026 > 0 ? average2026.toFixed(1) : "0.0",
            averageScore2025: average2025 > 0 ? average2025.toFixed(1) : "0.0",
            bestScore: bestScoreRecord ? bestScoreRecord.score : "-",
            bestScore2026: bestScoreRecord2026 ? bestScoreRecord2026.score : "-",
            bestScore2025: bestScoreRecord2025 ? bestScoreRecord2025.score : "-",
            bestScoreDetails: bestScoreRecord ? {
                course: bestScoreRecord.round.course,
                date: bestScoreRecord.round.date
            } : null,
            bestScoreDetails2026: bestScoreRecord2026 ? {
                course: bestScoreRecord2026.round.course,
                date: bestScoreRecord2026.round.date
            } : null,
            bestScoreDetails2025: bestScoreRecord2025 ? {
                course: bestScoreRecord2025.round.course,
                date: bestScoreRecord2025.round.date
            } : null
        };
    } catch (error: any) {
        console.error("Critical error in getDashboardStats:", error);
        return {
            totalRounds: 0,
            totalRounds2026: 0,
            totalRounds2025: 0,
            averageScore: "0.0",
            averageScore2026: "0.0",
            averageScore2025: "0.0",
            bestScore: "-",
            bestScore2026: "-",
            bestScore2025: "-",
            bestScoreDetails: null,
            bestScoreDetails2026: null,
            bestScoreDetails2025: null
        };
    }
}
