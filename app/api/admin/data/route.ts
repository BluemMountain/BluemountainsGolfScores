import { NextResponse } from "next/server";
import prisma from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
    try {
        const [rawMembers, rounds] = await Promise.all([
            prisma.member.findMany({
                orderBy: { name: "asc" },
            }),
            prisma.round.findMany({
                include: {
                    scores: {
                        include: {
                            member: true,
                        },
                    },
                },
                orderBy: { roundNumber: "desc" },
            }),
        ]);

        const members = rawMembers.sort((a, b) => {
            if (a.name === "박청산") return -1;
            if (b.name === "박청산") return 1;
            return a.name.localeCompare(b.name, "ko");
        });

        return NextResponse.json(
            { members, rounds },
            {
                headers: {
                    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
                },
            }
        );
    } catch (error) {
        console.error("Error in GET /api/admin/data:", error);
        return NextResponse.json(
            { error: "데이터를 불러오지 못했습니다." },
            { status: 500 }
        );
    }
}
