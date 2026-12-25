"use server";

import { getServerSession } from "next-auth";
import prisma from "@/lib/prisma";
import { revalidatePath } from "next/cache";
import { authOptions } from "@/lib/auth";
import {
  distributePenaltyAsCapital,
  PENALTY_DISTRIBUTION_NOTE_MARKER,
} from "@/lib/penaltyDistribution";

export async function requestExit(formData: FormData) {
  const session = await getServerSession(authOptions);
  
  if (!session?.user) {
    return { error: "Unauthenticated" };
  }

  const userMobile = (session.user as any).mobile;
  const rawRole = (session.user as any).role;
  const isController = userMobile === "01812000109" || rawRole === "CONTROLLER";
  const role = isController ? "CONTROLLER" : rawRole;

  if (!isController && role !== "ADMIN" && role !== "SECRETARY" && role !== "PRESIDENT") {
    return { error: "অনুমোদিত নয় (Unauthorized). শুধুমাত্র কন্ট্রোলার বা সম্পাদক সদস্য পদত্যাগের আবেদন করতে পারবেন।" };
  }

  const memberId = formData.get("memberId") as string;
  const reason = formData.get("reason") as string;

  if (!memberId || !reason) {
    return { error: "Member ID and reason are required" };
  }

  try {
    // Check if there is already a pending request for this user
    const existingRequest = await prisma.exitRequest.findFirst({
      where: { userId: memberId, status: { in: ["PENDING", "POLL_CREATED"] } }
    });

    if (existingRequest) {
      return { error: "An exit request is already in progress for this member." };
    }

    await prisma.exitRequest.create({
      data: {
        userId: memberId,
        reason,
        requestedBy: (session.user as any).id,
        status: "PENDING"
      }
    });

    revalidatePath("/dashboard/admin/exit-requests");
    return { success: true };
  } catch (error: any) {
    return { error: error.message || "Failed to create exit request" };
  }
}

export async function processExit(exitRequestId: string) {
  const session = await getServerSession(authOptions);
  
  if (!session?.user) {
    return { error: "Unauthenticated" };
  }

  const userMobile = (session.user as any).mobile;
  const rawRole = (session.user as any).role;
  const isController = userMobile === "01812000109" || rawRole === "CONTROLLER";
  const role = isController ? "CONTROLLER" : rawRole;

  if (!isController && role !== "ADMIN" && role !== "PRESIDENT") {
    return { error: "অনুমোদিত নয় (Unauthorized). শুধুমাত্র কন্ট্রোলার বা সভাপতি পদত্যাগ চূড়ান্ত অনুমোদন করতে পারবেন।" };
  }

  try {
    const approverId = (session.user as any).id || (session.user as any).mobile || "Admin";
    const result = await prisma.$transaction(
      async (tx) => {
        const exitReq = await tx.exitRequest.findUnique({
          where: { id: exitRequestId },
          include: { user: true }
        });

        if (!exitReq) throw new Error("Exit request not found");
        if (exitReq.status === "APPROVED") throw new Error("Already approved");

        // Penalty logic: 
        // If < 5 years, 15% penalty. If >= 5 years, 5% penalty.
        const msPerYear = 1000 * 60 * 60 * 24 * 365.25;
        const membershipDurationYears = (Date.now() - new Date(exitReq.user.joinDate).getTime()) / msPerYear;
        
        let penaltyPercentage = 0.15; // 15% default (under 5 years)
        if (membershipDurationYears >= 5) {
          penaltyPercentage = 0.05; // 5% after 5 years
        }

        const balance = exitReq.user.balance;
        const penaltyAmount = parseFloat((balance * penaltyPercentage).toFixed(2));
        const returnAmount = parseFloat((balance - penaltyAmount).toFixed(2));

        // Create transaction for return amount
        await tx.transaction.create({
          data: {
            userId: exitReq.user.id,
            type: "WITHDRAWAL",
            amount: returnAmount,
            status: "APPROVED",
            approvedBy: approverId,
          }
        });

        // Create transaction for penalty & distribute equally among remaining active members as club capital
        if (penaltyAmount > 0) {
          await tx.transaction.create({
            data: {
              userId: exitReq.user.id,
              type: "PENALTY",
              amount: penaltyAmount,
              note: "সদস্যপদ বাতিল জরিমানা (মূলধন হিসাবে বন্টিত)",
              status: "APPROVED",
              approvedBy: approverId,
            }
          });

          await distributePenaltyAsCapital(tx, {
            amount: penaltyAmount,
            note: `সদস্যপদ বাতিল ${PENALTY_DISTRIBUTION_NOTE_MARKER}`,
            approvedBy: approverId,
            excludeUserId: exitReq.user.id,
          });
        }

        // Mark user as inactive (and zero balance)
        await tx.user.update({
          where: { id: exitReq.user.id },
          data: { 
            activeStatus: false, 
            balance: 0,
            role: "EX_MEMBER" // Optional, can just be false activeStatus
          }
        });

        // Mark exit request as approved
        await tx.exitRequest.update({
          where: { id: exitRequestId },
          data: { status: "APPROVED", deductionAmount: penaltyAmount, refundAmount: returnAmount, approvedBy: approverId }
        });

        return { success: true, returnAmount, penaltyAmount };
      },
      { timeout: 30000, maxWait: 10000 }
    );

    revalidatePath("/dashboard");
    revalidatePath("/dashboard/admin/exit-requests");
    revalidatePath("/dashboard/reports");
    revalidatePath("/dashboard/admin/reports");
    return result;
  } catch (error: any) {
    return { error: error.message || "Failed to process exit" };
  }
}
