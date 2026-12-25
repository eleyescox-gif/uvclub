import type { Prisma } from "@prisma/client";

export const PENALTY_DISTRIBUTION_NOTE_MARKER = "জরিমানা (মূলধন) সমহারে বন্টন";

export interface PenaltyDistributionResult {
  distributed: boolean;
  total: number;
  activeCount: number;
  perMemberShare: number;
}

/**
 * Distributes a penalty/fine amount equally among all active, non-deleted members
 * as club capital (`PROFIT_POSTING`), using integer-paisa math so the total
 * distributed matches `amount` exactly with zero rounding drift.
 */
export async function distributePenaltyAsCapital(
  tx: Prisma.TransactionClient,
  params: {
    amount: number;
    note: string;
    approvedBy: string;
    excludeUserId?: string;
  }
): Promise<PenaltyDistributionResult> {
  const totalPaisa = Math.round((params.amount || 0) * 100);
  if (totalPaisa <= 0) {
    return { distributed: false, total: 0, activeCount: 0, perMemberShare: 0 };
  }

  const activeMembers = await tx.user.findMany({
    where: {
      activeStatus: true,
      isDeleted: false,
      ...(params.excludeUserId ? { id: { not: params.excludeUserId } } : {}),
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });

  if (activeMembers.length === 0) {
    return {
      distributed: false,
      total: totalPaisa / 100,
      activeCount: 0,
      perMemberShare: 0,
    };
  }

  const activeCount = activeMembers.length;
  const basePaisa = Math.floor(totalPaisa / activeCount);
  const remainderPaisa = totalPaisa - basePaisa * activeCount;
  const now = new Date();

  for (let i = 0; i < activeCount; i++) {
    const sharePaisa = basePaisa + (i < remainderPaisa ? 1 : 0);
    if (sharePaisa <= 0) continue;

    const share = sharePaisa / 100;
    const member = activeMembers[i];

    await tx.transaction.create({
      data: {
        userId: member.id,
        type: "PROFIT_POSTING",
        amount: share,
        note: params.note,
        status: "APPROVED",
        approvedBy: params.approvedBy,
        date: now,
      },
    });

    await tx.user.update({
      where: { id: member.id },
      data: {
        balance: { increment: share },
      },
    });
  }

  return {
    distributed: true,
    total: totalPaisa / 100,
    activeCount,
    perMemberShare: basePaisa / 100,
  };
}
