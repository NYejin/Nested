import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Query,
  Body,
  Req,
  UseGuards,
  Injectable,
  Module,
  NotFoundException,
  BadRequestException,
} from "@nestjs/common";
import { z } from "zod";
import { PrismaService } from "../../prisma/prisma.service";
import { Prisma } from "@prisma/client";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe";
import { JwtAuthGuard, RolesGuard, Roles } from "../auth/guards/auth.guards";
import { activityTier, TIER_LABEL, TIER_RANK, type ActivityTier } from "../../common/activity-tier";
import { NotificationsModule } from "../notifications/notifications.module";
import { NotificationsGateway } from "../notifications/notifications.gateway";

const noticeCreateSchema = z.object({
  title: z.string().min(1, "제목을 입력해주세요.").max(200),
  body: z.string().min(1, "내용을 입력해주세요.").max(5000),
  pinned: z.boolean().optional(),
});
const noticeUpdateSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  body: z.string().min(1).max(5000).optional(),
  pinned: z.boolean().optional(),
});
const HOME_BANNER_POSITION = "메인 상단";
const MAX_TOTAL_HOME_SLIDES = 5;
const DEFAULT_HOME_SLIDE_COUNT = 1;
const MAX_HOME_BANNERS = MAX_TOTAL_HOME_SLIDES - DEFAULT_HOME_SLIDE_COUNT;

const bannerLinkSchema = z
  .string()
  .trim()
  .max(500)
  .refine((value) => {
    if (value.startsWith("/") && !value.startsWith("//")) return true;
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  }, "연결 주소는 /로 시작하는 내부 경로 또는 http(s) 주소여야 해요.");

const bannerCreateSchema = z.object({
  title: z.string().min(1, "제목을 입력해주세요.").max(200),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/, "색상 형식이 올바르지 않아요."),
  position: z.literal(HOME_BANNER_POSITION).optional(),
  linkUrl: bannerLinkSchema.nullable().optional(),
  imageUrl: z.string().url().max(1000).nullable().optional(),
  active: z.boolean().optional(),
});
const bannerUpdateSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  position: z.literal(HOME_BANNER_POSITION).optional(),
  linkUrl: bannerLinkSchema.nullable().optional(),
  imageUrl: z.string().url().max(1000).nullable().optional(),
  active: z.boolean().optional(),
  order: z.number().int().min(1).optional(),
});
const bannerReorderSchema = z.object({
  ids: z.array(z.string().min(1)).max(20),
});
const couponCreateSchema = z.object({
  code: z.string().min(1, "코드를 입력해주세요.").max(50),
  type: z.enum(["FIXED", "PERCENT"]),
  value: z.number().int().positive("할인값은 0보다 커야 해요."),
  maxDiscount: z.number().int().positive().nullable().optional(),
  minSpend: z.number().int().min(0).optional(),
  validFrom: z.string().min(1),
  validTo: z.string().min(1),
  usageLimit: z.number().int().positive().nullable().optional(),
});

// 코드(code)는 발급 후 바꾸면 이미 공유된 쿠폰 코드가 깨지니 수정 대상에서
// 뺐다. kind/ownerId도 뺐다 — 이 CRUD는 관리자가 만드는 공용(GENERAL)
// 쿠폰 전용이고(createCoupon이 항상 kind: "GENERAL", ownerId: null로
// 생성한다), 생일 쿠폰(BIRTHDAY)은 별도 시스템(birthday-coupon.module.ts)이
// 발급하는 것이라 여기서 종류를 바꿔치기할 수 있게 열어두면 안 된다.
const couponUpdateSchema = couponCreateSchema.omit({ code: true }).partial();

@Injectable()
export class AdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsGateway: NotificationsGateway,
  ) { }

  // role 필터는 DB where에서 처리하고, tier(등급)는 계산 필드라
  // JS에서 필터/정렬/페이징한다. 기존에 있던 take: 100 상한선은 페이징이
  // 생기면서 제거한다 (안 그러면 101번째부터는 아예 조회가 안 됨).
  async members(query: {
    q?: string;
    role?: "GUEST" | "HOST" | "ADMIN";
    tier?: ActivityTier;
    sortBy?: string;
    sortOrder?: "asc" | "desc";
    page?: number;
    pageSize?: number;
  }) {
    const {
      q,
      role,
      tier: tierFilter,
      sortBy = "createdAt",
      sortOrder = "desc",
      page = 1,
      pageSize = 20,
    } = query;

    const rows = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        ...(q
          ? { OR: [{ name: { contains: q } }, { email: { contains: q } }] }
          : {}),
        ...(role ? { role } : {}),
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        suspended: true,
        createdAt: true,
        verifiedAt: true,
        _count: { select: { reviews: true } },
        reservations: { where: { status: { in: ["COMPLETED", "EARLY_CHECKOUT_APPROVED"] } }, select: { id: true } },
        // 입주자로서 받은 평가(TenantReview)의 별점 목록. 평균은
        // 아래에서 JS로 계산한다 (Prisma가 관계의 평균을 select 안에서
        // 바로 못 구해주기 때문).
        tenantReviewsReceived: { select: { rating: true } },
      },
    });

    // 신고 건수는 관계로 못 가져오므로 별도 집계.
    // targetType이 "USER"인 신고만 모아서, targetId(=회원 id)별로 개수를
    // 센다. 회원 전체를 한 번의 쿼리로 처리해 N+1을 피한다.
    const userIds = rows.map((u) => u.id);
    const reportGroups = await this.prisma.report.groupBy({
      by: ["targetId"],
      where: { targetType: "USER", targetId: { in: userIds } },
      _count: { targetId: true },
    });
    const reportCountMap = new Map(
      reportGroups.map((g) => [g.targetId, g._count.targetId]),
    );

    let enriched = rows.map(({ _count, reservations, tenantReviewsReceived, ...u }) => {
      const completedStays = reservations.length;
      const reviewsWritten = _count.reviews;
      const tier = activityTier(completedStays, reviewsWritten);

      const reviewCount = tenantReviewsReceived.length;
      const avgRating =
        reviewCount > 0
          ? Math.round(
            (tenantReviewsReceived.reduce((sum, r) => sum + r.rating, 0) / reviewCount) * 10,
          ) / 10
          : null;

      return {
        ...u,
        verified: u.verifiedAt != null,
        tier,
        tierLabel: TIER_LABEL[tier],
        completedStays,
        reviewsWritten,
        avgRating,
        reviewCount,
        reportCount: reportCountMap.get(u.id) ?? 0,
      };
    });

    // 등급 필터 (계산 필드라 JS에서 처리)
    if (tierFilter) {
      enriched = enriched.filter((u) => u.tier === tierFilter);
    }

    // 헤더 클릭 정렬 — tier는 순서가 있는 값이라 랭크로 변환해서 비교
    // TIER_RANK 는 activity-tier.ts 에서 import (5단계 확장에 맞춰 한 곳에서 관리).
    enriched.sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case "name":
          cmp = a.name.localeCompare(b.name);
          break;
        case "role":
          cmp = a.role.localeCompare(b.role);
          break;
        case "tier":
          cmp = TIER_RANK[a.tier] - TIER_RANK[b.tier];
          break;
        case "completedStays":
          cmp = a.completedStays - b.completedStays;
          break;
        case "reviewsWritten":
          cmp = a.reviewsWritten - b.reviewsWritten;
          break;
        case "avgRating":
          cmp = (a.avgRating ?? -1) - (b.avgRating ?? -1);
          break;
        case "reportCount":
          cmp = a.reportCount - b.reportCount;
          break;
        case "createdAt":
        default:
          cmp = a.createdAt.getTime() - b.createdAt.getTime();
      }
      return sortOrder === "asc" ? cmp : -cmp;
    });

    const total = enriched.length;
    const start = (page - 1) * pageSize;
    const items = enriched.slice(start, start + pageSize);

    return { items, total, page, pageSize };
  }

  // Admin marks identity as checked (or revokes it). Separate from
  // emailVerified: that only proves the address works, this is a human check.
  async setVerified(userId: string, verified: boolean) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException({
        code: "USER_NOT_FOUND",
        message: "사용자를 찾을 수 없어요.",
      });
    }
    return this.prisma.user.update({
      where: { id: userId },
      data: { verifiedAt: verified ? new Date() : null },
      select: { id: true, verifiedAt: true },
    });
  }

  setSuspended(adminId: string, userId: string, suspended: boolean) {
    // An admin locking themselves out would be an easy footgun — block it.
    if (adminId === userId) {
      throw new BadRequestException({
        code: "CANNOT_SUSPEND_SELF",
        message: "본인 계정은 정지할 수 없어요.",
      });
    }
    return this.prisma.user.update({
      where: { id: userId },
      data: { suspended },
    });
  }

  // Change a member's role. Guests can promote themselves via
  // POST /auth/become-host; this is the operational path — granting ADMIN, or
  // demoting someone who shouldn't be hosting.
  async setRole(
    adminId: string,
    userId: string,
    role: "GUEST" | "HOST" | "ADMIN",
  ) {
    // Removing your own admin rights would lock you out of this very screen.
    if (adminId === userId) {
      throw new BadRequestException({
        code: "CANNOT_CHANGE_OWN_ROLE",
        message: "본인 계정의 역할은 변경할 수 없어요.",
      });
    }
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!user) {
      throw new NotFoundException({
        code: "USER_NOT_FOUND",
        message: "사용자를 찾을 수 없어요.",
      });
    }
    // The target keeps their old role until their token refreshes — guards read
    // it from the JWT. Existing sessions are dropped so they re-authenticate.
    const [updated] = await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { role },
        select: { id: true, role: true },
      }),
      this.prisma.refreshToken.deleteMany({ where: { userId } }),
    ]);
    return updated;
  }

  // listing approvals (숙소 승인)
  pendingRooms() {
    return this.prisma.room.findMany({
      where: { published: false },
      orderBy: { createdAt: "desc" },
      // Images matter here: an admin approving a listing needs to see the
      // photos, not just its name.
      include: {
        host: { select: { name: true } },
        images: { orderBy: { order: "asc" } },
      },
    });
  }
  // 게시중인 숙소 — 별점이 낮은 순으로 정렬해 관리자가 문제 매물을 먼저 보게 합니다.
  // 후기가 적으면 평균이 흔들리므로 reviewCount를 함께 내려 UI에서 판단하게 합니다.
  //
  // 신규 — 유형(buildingType)/형태·인실(rentalUnit) 필터, 호스트 닉네임 검색,
  // 페이징을 추가한다. 정렬 규칙("무후기는 맨 뒤")이 DB orderBy만으로 표현이
  // 안 되므로, 지금 규모(관리자용 전체 게시 숙소)에서는 전체를 가져와 JS에서
  // 정렬한 뒤 메모리에서 페이지를 자른다. 숙소 수가 크게 늘어나면 이 방식은
  // 성능 이슈가 될 수 있어 raw SQL(CASE WHEN) 기반 DB 정렬로 바꾸는 걸 고려할 것.
  async publishedRooms(query: {
    buildingType?: string;
    rentalUnit?: string;
    nickname?: string;
    page?: number;
    pageSize?: number;
  }) {
    const { buildingType, rentalUnit, nickname, page = 1, pageSize = 20 } = query;

    const rooms = await this.prisma.room.findMany({
      where: {
        published: true,
        ...(buildingType ? { buildingType: buildingType as any } : {}),
        ...(rentalUnit ? { rentalUnit: rentalUnit as any } : {}),
        ...(nickname
          ? { host: { name: { contains: nickname, mode: "insensitive" } } }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      include: {
        host: { select: { name: true } },
        images: { orderBy: { order: "asc" } },
        reviews: { select: { rating: true } },
      },
    });

    const sorted = rooms
      .map((room) => {
        const ratings = room.reviews.map((r) => r.rating);
        const reviewCount = ratings.length;
        const rating = reviewCount
          ? ratings.reduce((sum, n) => sum + n, 0) / reviewCount
          : 0;
        const { reviews, ...rest } = room;
        return { ...rest, rating: Number(rating.toFixed(2)), reviewCount };
      })
      .sort((a, b) => {
        // 후기 없는 숙소는 평가할 근거가 없으므로 뒤로 보냅니다.
        if (!a.reviewCount && !b.reviewCount) return 0;
        if (!a.reviewCount) return 1;
        if (!b.reviewCount) return -1;
        return a.rating - b.rating;
      });

    const total = sorted.length;
    const start = (page - 1) * pageSize;
    const items = sorted.slice(start, start + pageSize);

    return { items, total, page, pageSize };
  }

  async setPublished(id: string, published: boolean) {
    const room = await this.prisma.room.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        hostId: true,
        published: true,
      },
    });

    if (!room) {
      throw new NotFoundException({
        code: "ROOM_NOT_FOUND",
        message: "숙소를 찾을 수 없습니다.",
      });
    }

    // 이미 같은 상태라면 중복 알림 없이 그대로 처리
    if (room.published === published) {
      return this.prisma.room.update({
        where: { id },
        data: { published },
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const updatedRoom = await tx.room.update({
        where: { id },
        data: { published },
      });

      // 공개 전환과 게시 중단 모두 호스트에게 알립니다. 중단은 호스트가
      // 이유를 모르면 문의로 이어지므로 알림을 생략하지 않습니다.
      const notification = await tx.notification.create({
        data: {
          userId: room.hostId,
          type: published ? "ROOM_APPROVED" : "ROOM_UNPUBLISHED",
          title: published
            ? "숙소 등록이 승인되었어요"
            : "숙소 게시가 중단되었어요",
          body: published
            ? `"${room.name}" 숙소가 승인되어 서비스에 공개되었습니다.`
            : `"${room.name}" 숙소가 관리자에 의해 비공개 처리되었습니다. 자세한 내용은 고객센터로 문의해 주세요.`,
          targetUrl: "/host/listings",
        },
      });

      return {
        updatedRoom,
        notification,
      };
    });

    if (result.notification) {
      this.notificationsGateway.emitToUser(room.hostId, result.notification);
    }

    return result.updatedRoom;
  }

  // Reject a submission outright. Unlike RoomsService.remove this isn't scoped
  // to the owner — an admin is by definition acting on someone else's listing.
  // Only unpublished rooms may be rejected, so this can't be used to nuke a
  // live listing out from under a host.
  async rejectRoom(id: string) {
    const room = await this.prisma.room.findUnique({
      where: { id },
      include: { _count: { select: { reservations: true } } },
    });
    if (!room) {
      throw new NotFoundException({
        code: "ROOM_NOT_FOUND",
        message: "숙소를 찾을 수 없습니다.",
      });
    }
    if (room.published) {
      throw new BadRequestException({
        code: "ALREADY_PUBLISHED",
        message:
          "이미 게시된 숙소는 거부할 수 없습니다. 먼저 게시를 취소해주세요.",
      });
    }
    // Reservations have an FK RESTRICT, so the delete would fail at the DB
    // level with an opaque error. Say so plainly instead.
    if (room._count.reservations > 0) {
      throw new BadRequestException({
        code: "HAS_RESERVATIONS",
        message: "예약이 있는 숙소는 삭제할 수 없습니다.",
      });
    }
    const notification = await this.prisma.$transaction(async (tx) => {
      await tx.room.delete({
        where: { id },
      });

      return tx.notification.create({
        data: {
          userId: room.hostId,
          type: "ROOM_REJECTED",
          title: "숙소 등록이 반려되었어요",
          body: `"${room.name}" 숙소 등록이 반려되었습니다. 내용을 확인한 뒤 다시 등록해주세요.`,
          targetUrl: "/host/listings",
        },
      });
    });

    this.notificationsGateway.emitToUser(room.hostId, notification);

    return { ok: true };
  }

  // reports (신고 관리)
  async reports(status?: string, take = 20, skip = 0) {
    const where = status ? { status: status as any } : {};
    const [rows, total] = await Promise.all([
      this.prisma.report.findMany({
        where,
        orderBy: { createdAt: "desc" },
        include: { reporter: { select: { name: true } } },
        take,
        skip,
      }),
      this.prisma.report.count({ where }),
    ]);

    // targetId는 신고 종류마다 다른 테이블을 가리키는 다형(polymorphic)
    // 참조라 Report에 직접 관계(relation)를 걸 수가 없다. 그래서 종류별로
    // id를 묶어뒀다가, 타입당 쿼리 한 번씩(최대 6번)만 날려서 이름을
    // 채운다 — row마다 따로 조회하면 N+1이 된다.
    const idsByType: Record<
      "ROOM" | "REVIEW" | "USER" | "MESSAGE" | "COMMUNITY_POST" | "COMMUNITY_COMMENT",
      string[]
    > = {
      ROOM: [], REVIEW: [], USER: [], MESSAGE: [], COMMUNITY_POST: [], COMMUNITY_COMMENT: [],
    };
    for (const r of rows) idsByType[r.targetType as keyof typeof idsByType]?.push(r.targetId);

    const nameOf = new Map<string, string>();

    const [rooms, reviews, users, posts, comments, chatMessages, directMessages] = await Promise.all([
      // 방 자체엔 "닉네임"이 없으니, 신고당한 대상을 사람으로 통일하기
      // 위해 그 방 호스트의 닉네임을 보여준다.
      idsByType.ROOM.length
        ? this.prisma.room.findMany({
          where: { id: { in: idsByType.ROOM } },
          select: { id: true, host: { select: { name: true } } },
        })
        : [],
      idsByType.REVIEW.length
        ? this.prisma.review.findMany({
          where: { id: { in: idsByType.REVIEW } },
          select: { id: true, author: { select: { name: true } } },
        })
        : [],
      idsByType.USER.length
        ? this.prisma.user.findMany({ where: { id: { in: idsByType.USER } }, select: { id: true, name: true } })
        : [],
      idsByType.COMMUNITY_POST.length
        ? this.prisma.post.findMany({
          where: { id: { in: idsByType.COMMUNITY_POST } },
          select: { id: true, author: { select: { name: true } } },
        })
        : [],
      idsByType.COMMUNITY_COMMENT.length
        ? this.prisma.comment.findMany({
          where: { id: { in: idsByType.COMMUNITY_COMMENT } },
          select: { id: true, author: { select: { name: true } } },
        })
        : [],
      // MESSAGE는 채팅방 메시지(Message)일 수도, 1:1 다이렉트 메시지
      // (DirectMessage)일 수도 있다 — reportedUserId()와 같은 이유로
      // 두 테이블 다 조회해서 먼저 걸리는 쪽을 쓴다.
      idsByType.MESSAGE.length
        ? this.prisma.message.findMany({
          where: { id: { in: idsByType.MESSAGE } },
          select: { id: true, sender: { select: { name: true } } },
        })
        : [],
      idsByType.MESSAGE.length
        ? this.prisma.directMessage.findMany({
          where: { id: { in: idsByType.MESSAGE } },
          select: { id: true, sender: { select: { name: true } } },
        })
        : [],
    ]);

    rooms.forEach((x) => nameOf.set(x.id, x.host?.name ?? "알 수 없음"));
    reviews.forEach((x) => nameOf.set(x.id, x.author?.name ?? "알 수 없음"));
    users.forEach((x) => nameOf.set(x.id, x.name));
    posts.forEach((x) => nameOf.set(x.id, x.author?.name ?? "알 수 없음"));
    comments.forEach((x) => nameOf.set(x.id, x.author?.name ?? "알 수 없음"));
    chatMessages.forEach((x) => nameOf.set(x.id, x.sender?.name ?? "알 수 없음"));
    directMessages.forEach((x) => nameOf.set(x.id, x.sender?.name ?? "알 수 없음"));

    // Flatten the reporter relation so the client gets a plain name string.
    const items = rows.map((r: (typeof rows)[number]) => ({
      id: r.id,
      targetType: r.targetType,
      targetId: r.targetId,
      // null이면 대상이 이미 삭제됐거나(탈퇴 회원 등) 못 찾은 것 — 프론트가
      // 이 경우 targetId를 대신 보여주도록 남겨둔다.
      targetName: nameOf.get(r.targetId) ?? null,
      reason: r.reason,
      status: r.status,
      createdAt: r.createdAt,
      reporterId: r.reporterId,
      reporterName: r.reporter?.name ?? "알 수 없음",
    }));
    return { rows: items, total, take, skip };
  }
  // ── 휴지통 (소프트 삭제된 커뮤니티 콘텐츠) ──
  // 삭제는 deletedAt 을 찍어두기만 하므로, 여기서 목록을 보여주고 되돌린다.
  async trash() {
    const [posts, comments] = await Promise.all([
      this.prisma.post.findMany({
        where: { deletedAt: { not: null } },
        orderBy: { deletedAt: "desc" },
        take: 200,
        include: { author: { select: { name: true } } },
      }),
      this.prisma.comment.findMany({
        where: { deletedAt: { not: null } },
        orderBy: { deletedAt: "desc" },
        take: 200,
        include: {
          author: { select: { name: true } },
          post: { select: { id: true, title: true } },
        },
      }),
    ]);

    return {
      posts: posts.map((p) => ({
        id: p.id,
        title: p.title,
        body: p.body,
        authorName: p.author?.name ?? "알 수 없음",
        deletedAt: p.deletedAt,
        createdAt: p.createdAt,
      })),
      comments: comments.map((c) => ({
        id: c.id,
        body: c.body,
        authorName: c.author?.name ?? "알 수 없음",
        postId: c.post?.id ?? null,
        postTitle: c.post?.title ?? "(삭제된 게시글)",
        deletedAt: c.deletedAt,
        createdAt: c.createdAt,
      })),
    };
  }

  async restorePost(id: string) {
    const post = await this.prisma.post.findUnique({
      where: { id },
      select: { id: true, deletedAt: true },
    });
    if (!post)
      throw new NotFoundException({
        code: "POST_NOT_FOUND",
        message: "게시글을 찾을 수 없습니다.",
      });
    if (!post.deletedAt) return { ok: true };

    await this.prisma.post.update({
      where: { id },
      data: { deletedAt: null },
    });
    return { ok: true };
  }

  async restoreComment(id: string) {
    const comment = await this.prisma.comment.findUnique({
      where: { id },
      select: { id: true, deletedAt: true, postId: true },
    });
    if (!comment)
      throw new NotFoundException({
        code: "COMMENT_NOT_FOUND",
        message: "댓글을 찾을 수 없습니다.",
      });
    if (!comment.deletedAt) return { ok: true };

    // 원글이 삭제된 상태면 댓글만 살려도 화면에 나오지 않는다.
    const post = await this.prisma.post.findUnique({
      where: { id: comment.postId },
      select: { deletedAt: true },
    });

    await this.prisma.$transaction([
      this.prisma.comment.update({
        where: { id },
        data: { deletedAt: null },
      }),
      ...(post?.deletedAt
        ? [
          this.prisma.post.update({
            where: { id: comment.postId },
            data: { deletedAt: null },
          }),
        ]
        : []),
    ]);
    return { ok: true, restoredPost: !!post?.deletedAt };
  }

  async setReportStatus(id: string, status: string) {
    // 검토 중으로 변경할 때는 상태만 변경
    if (status !== "RESOLVED") {
      return this.prisma.report.update({
        where: { id },
        data: { status: status as any },
      });
    }

    // 처리 완료 알림을 받을 신고자·피신고자 확인
    const context = await this.reportContext(id);

    const recipientIds = Array.from(
      new Set(
        [context.reporter.id, context.reported?.id].filter(
          (userId): userId is string => Boolean(userId),
        ),
      ),
    );

    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      // 동일 신고의 처리 완료 알림 중복 전송 방지
      const updated = await tx.report.updateMany({
        where: {
          id,
          resolvedNotifiedAt: null,
        },
        data: {
          status: "RESOLVED",
          resolvedAt: now,
          resolvedNotifiedAt: now,
        },
      });

      if (updated.count === 0) {
        throw new BadRequestException({
          code: "REPORT_ALREADY_RESOLVED",
          message: "이미 처리 완료된 신고입니다.",
        });
      }

      const notifications = await Promise.all(
        recipientIds.map((userId) =>
          tx.notification.create({
            data: {
              userId,
              type: "REPORT",
              title: "신고 처리가 완료되었습니다",
              body: "관련 신고에 대한 관리자 검토 및 처리가 완료되었습니다.",
              targetUrl: "/me/notifications",
            },
          }),
        ),
      );

      const report = await tx.report.findUnique({
        where: { id },
      });

      return {
        report,
        notifications,
      };
    });

    // 접속 중인 사용자에게 실시간 전송
    for (const notification of result.notifications) {
      this.notificationsGateway.emitToUser(notification.userId, notification);
    }

    return result.report;
  }

  // 신고 상세 컨텍스트 — 신고자/피신고자 계정과, MESSAGE 신고라면 연결된
  // 채팅(채팅방 or 1:1 다이렉트)의 위치를 함께 내려준다. 신고 관리 화면의
  // "계정 조회" / "채팅 보기" 버튼이 이 응답을 사용한다.
  async reportContext(reportId: string) {
    const report = await this.prisma.report.findUnique({
      where: { id: reportId },
      include: { reporter: { select: { id: true, name: true, email: true } } },
    });
    if (!report) {
      throw new NotFoundException({
        code: "REPORT_NOT_FOUND",
        message: "신고를 찾을 수 없어요.",
      });
    }

    let reported: { id: string; name: string; email: string } | null = null;
    let chat: { kind: "ROOM" | "DIRECT"; id: string } | null = null;
    // MESSAGE의 "채팅 보기"랑 같은 역할 — REVIEW 신고는 관리자가 "어떤
    // 숙소의, 누가 쓴, 언제 쓴 무슨 내용"인지 한 번에 볼 수 있어야 한다.
    let review: {
      id: string;
      body: string;
      rating: number;
      createdAt: Date;
      room: { id: string; name: string };
    } | null = null;

    if (report.targetType === "USER") {
      reported = await this.prisma.user.findUnique({
        where: { id: report.targetId },
        select: { id: true, name: true, email: true },
      });
    } else if (report.targetType === "ROOM") {
      const room = await this.prisma.room.findUnique({
        where: { id: report.targetId },
        select: { host: { select: { id: true, name: true, email: true } } },
      });
      reported = room?.host ?? null;
    } else if (report.targetType === "REVIEW") {
      const found = await this.prisma.review.findUnique({
        where: { id: report.targetId },
        select: {
          id: true,
          body: true,
          rating: true,
          createdAt: true,
          author: { select: { id: true, name: true, email: true } },
          room: { select: { id: true, name: true } },
        },
      });
      reported = found?.author ?? null;
      if (found) {
        review = {
          id: found.id,
          body: found.body,
          rating: found.rating,
          createdAt: found.createdAt,
          room: found.room,
        };
      }
    } else if (report.targetType === "COMMUNITY_POST") {
      const post = await this.prisma.post.findUnique({
        where: { id: report.targetId },
        select: { author: { select: { id: true, name: true, email: true } } },
      });
      reported = post?.author ?? null;
    } else if (report.targetType === "COMMUNITY_COMMENT") {
      const comment = await this.prisma.comment.findUnique({
        where: { id: report.targetId },
        select: { author: { select: { id: true, name: true, email: true } } },
      });
      reported = comment?.author ?? null;
    } else if (report.targetType === "MESSAGE") {
      const roomMessage = await this.prisma.message.findUnique({
        where: { id: report.targetId },
        select: {
          chatRoomId: true,
          sender: { select: { id: true, name: true, email: true } },
        },
      });
      if (roomMessage) {
        reported = roomMessage.sender;
        chat = { kind: "ROOM", id: roomMessage.chatRoomId };
      } else {
        const directMessage = await this.prisma.directMessage.findUnique({
          where: { id: report.targetId },
          select: {
            conversationId: true,
            sender: { select: { id: true, name: true, email: true } },
          },
        });
        if (directMessage) {
          reported = directMessage.sender;
          chat = { kind: "DIRECT", id: directMessage.conversationId };
        }
      }
    }

    return { reporter: report.reporter, reported, chat, review };
  }

  // 채팅방(숙소 문의) 대화 조회 — 관리자는 대화 참여자가 아니어도
  // 신고된 메시지가 오간 대화 전체를 볼 수 있어야 한다.
  async roomChat(chatRoomId: string) {
    const room = await this.prisma.chatRoom.findUnique({
      where: { id: chatRoomId },
      include: {
        guest: { select: { id: true, name: true, email: true } },
        host: { select: { id: true, name: true, email: true } },
        messages: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            senderId: true,
            body: true,
            imageUrl: true,
            createdAt: true,
          },
        },
      },
    });
    if (!room) {
      throw new NotFoundException({
        code: "CHAT_ROOM_NOT_FOUND",
        message: "대화방을 찾을 수 없어요.",
      });
    }
    return { guest: room.guest, host: room.host, messages: room.messages };
  }

  // 1:1 다이렉트 대화 조회 (관리자용)
  async directChat(conversationId: string) {
    const conversation = await this.prisma.directConversation.findUnique({
      where: { id: conversationId },
      include: {
        participantA: { select: { id: true, name: true, email: true } },
        participantB: { select: { id: true, name: true, email: true } },
        messages: {
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            senderId: true,
            body: true,
            imageUrl: true,
            createdAt: true,
          },
        },
      },
    });
    if (!conversation) {
      throw new NotFoundException({
        code: "CONVERSATION_NOT_FOUND",
        message: "대화를 찾을 수 없어요.",
      });
    }
    return {
      participantA: conversation.participantA,
      participantB: conversation.participantB,
      messages: conversation.messages,
    };
  }

  // 신고 처리 알림 — 신고자/피신고자에게 처리 결과를 알림으로 보낸다.
  // 알림 타입은 스키마상 별도 REPORT 타입이 없어 SYSTEM 을 사용한다.
  async notifyReportParties(
    reportId: string,
    target: "REPORTER" | "REPORTED",
    message?: string,
  ) {
    const context = await this.reportContext(reportId);

    const recipient =
      target === "REPORTER" ? context.reporter : context.reported;

    if (!recipient) {
      throw new NotFoundException({
        code: "RECIPIENT_NOT_FOUND",
        message:
          target === "REPORTER"
            ? "신고자 계정을 찾을 수 없습니다."
            : "피신고자 계정을 찾을 수 없습니다.",
      });
    }

    const title =
      target === "REPORTER" ? "신고 처리 안내" : "신고 접수 및 처리 안내";

    const defaultBody =
      target === "REPORTER"
        ? "접수하신 신고를 관리자가 확인하여 처리 중입니다."
        : "회원님과 관련된 신고가 접수되어 관리자가 검토 중입니다.";

    const notification = await this.prisma.$transaction(async (tx) => {
      const now = new Date();

      const updated =
        target === "REPORTER"
          ? await tx.report.updateMany({
            where: {
              id: reportId,
              reporterNotifiedAt: null,
            },
            data: {
              reporterNotifiedAt: now,
            },
          })
          : await tx.report.updateMany({
            where: {
              id: reportId,
              reportedNotifiedAt: null,
            },
            data: {
              reportedNotifiedAt: now,
            },
          });

      if (updated.count === 0) {
        throw new BadRequestException({
          code: "REPORT_NOTIFICATION_ALREADY_SENT",
          message: "이미 해당 계정에 처리 알림을 전송했습니다.",
        });
      }

      return tx.notification.create({
        data: {
          userId: recipient.id,
          type: "REPORT",
          title,
          body: message?.trim()
            ? `${defaultBody}\n${message.trim()}`
            : defaultBody,
          targetUrl: "/me/notifications",
        },
      });
    });

    this.notificationsGateway.emitToUser(recipient.id, notification);

    return notification;
  }

  // stats / revenue (통계 · 매출)
  async stats() {
    const [users, rooms, reservations, paidAgg] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.room.count(),
      this.prisma.reservation.count(),
      this.prisma.payment.aggregate({
        _sum: { amount: true },
        where: { status: "PAID" },
      }),
    ]);
    const gmv = paidAgg._sum.amount ?? 0;
    return {
      users,
      rooms,
      reservations,
      gmv,
      commission: Math.round(gmv * 0.05),
    };
  }

  // 대시보드 전용 집계. 카드가 많아 요청을 하나로 묶는다.
  // 오늘/어제 값을 함께 구해 "전일 대비" 증감률까지 계산해 돌려준다.
  async dashboardSummary() {
    const now = new Date();

    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterdayStart = new Date(todayStart);
    yesterdayStart.setDate(yesterdayStart.getDate() - 1);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const between = (from: Date, to: Date) => ({ gte: from, lt: to });
    const CANCELLED = ["CANCELLED_BY_GUEST", "CANCELLED_BY_HOST"] as const;

    const [
      todayReservations,
      todayNewUsers,
      todayNewHosts,
      todayInquiries,
      todayReports,
      todayCancels,
      ydayReservations,
      ydayNewUsers,
      ydayNewHosts,
      ydayInquiries,
      ydayReports,
      ydayCancels,
      monthPaidAgg,
      lastMonthPaidAgg,
      hostCount,
      lastMonthMembers,
      lastMonthHosts,
      lastMonthRooms,
      roomCount,
      memberCount,
      ratingAgg,
      reservationsByStatus,
      checkedOutConfirmed,
    ] = await Promise.all([
      this.prisma.reservation.count({ where: { createdAt: between(todayStart, now) } }),
      this.prisma.user.count({ where: { createdAt: between(todayStart, now) } }),
      this.prisma.user.count({ where: { role: "HOST", createdAt: between(todayStart, now) } }),
      this.prisma.inquiry.count({ where: { createdAt: between(todayStart, now) } }),
      this.prisma.report.count({ where: { createdAt: between(todayStart, now) } }),
      this.prisma.reservation.count({
        where: { status: { in: CANCELLED as any }, createdAt: between(todayStart, now) },
      }),
      this.prisma.reservation.count({ where: { createdAt: between(yesterdayStart, todayStart) } }),
      this.prisma.user.count({ where: { createdAt: between(yesterdayStart, todayStart) } }),
      this.prisma.user.count({ where: { role: "HOST", createdAt: between(yesterdayStart, todayStart) } }),
      this.prisma.inquiry.count({ where: { createdAt: between(yesterdayStart, todayStart) } }),
      this.prisma.report.count({ where: { createdAt: between(yesterdayStart, todayStart) } }),
      this.prisma.reservation.count({
        where: { status: { in: CANCELLED as any }, createdAt: between(yesterdayStart, todayStart) },
      }),
      this.prisma.payment.aggregate({
        _sum: { amount: true },
        where: { status: "PAID", createdAt: { gte: monthStart } },
      }),
      // 지난 달(전체) 매출 — 이번 달 매출/순수익/GMV/수수료 카드가 다
      // 같은 매출 흐름에서 나온 숫자라, "지난달 대비"는 이 하나의 매출
      // 비교값을 공유해서 쓴다.
      this.prisma.payment.aggregate({
        _sum: { amount: true },
        where: { status: "PAID", createdAt: { gte: lastMonthStart, lt: monthStart } },
      }),
      this.prisma.user.count({ where: { role: "HOST" } }),
      // 회원/호스트/숙소 "지난달 대비"는 지난달이 시작하던 시점에 이미
      // 존재했던 개수와, 지금 총개수를 비교한다.
      this.prisma.user.count({ where: { createdAt: { lt: monthStart } } }),
      this.prisma.user.count({ where: { role: "HOST", createdAt: { lt: monthStart } } }),
      this.prisma.room.count({ where: { createdAt: { lt: monthStart } } }),
      this.prisma.room.count(),
      this.prisma.user.count(),
      this.prisma.review.aggregate({ _avg: { rating: true } }),
      this.prisma.reservation.groupBy({
        by: ["status"],
        _count: { _all: true },
      }),
      // 정산 지연 — 체크아웃은 끝났는데 아직 CONFIRMED로 남아있는 예약.
      // 정산 예정일(체크아웃 다음 달 25일) 계산은 JS에서 하는 게 더
      // 명확해서, 대상 후보만 넉넉히 가져와 아래에서 걸러낸다.
      this.prisma.reservation.findMany({
        where: { status: "CONFIRMED", checkOut: { lte: now } },
        select: { checkOut: true },
      }),
    ]);

    const delta = (today: number, yesterday: number): number | null =>
      yesterday === 0 ? null : Math.round(((today - yesterday) / yesterday) * 100);

    const monthRevenue = monthPaidAgg._sum.amount ?? 0;
    const lastMonthRevenue = lastMonthPaidAgg._sum.amount ?? 0;

    // 핵심 KPI 카드용 "지난달 대비". GMV/수수료수익/이번달매출/이번달
    // 순수익은 전부 같은 매출 흐름에서 나온 숫자라 revenueDeltaPct 하나를
    // 같이 쓴다 — GMV·수수료는 누적값이라 엄밀한 "성장률"은 아니고,
    // "이번 달 매출 흐름이 지난달 대비 어떤지"를 보여주는 근사치다.
    const revenueDeltaPct = delta(monthRevenue, lastMonthRevenue);
    const membersDeltaPct = delta(memberCount, lastMonthMembers);
    const hostsDeltaPct = delta(hostCount, lastMonthHosts);
    const roomsDeltaPct = delta(roomCount, lastMonthRooms);

    const statusCount: Record<string, number> = {};
    for (const row of reservationsByStatus) {
      statusCount[row.status] = row._count._all;
    }
    const sumStatus = (...keys: string[]) =>
      keys.reduce((acc, k) => acc + (statusCount[k] ?? 0), 0);

    // 정산 예정일 = 체크아웃 다음 달 25일 (/admin/revenue 카드에 안내된
    // 것과 같은 규칙). 그 날짜가 이미 지났는데 아직 CONFIRMED로 남아
    // 있으면 "지연"이다 — 정상적으로 나갈 예정인 정산까지 세면 항상 큰
    // 숫자가 떠서 "처리해야 할 업무"로서 의미가 없어진다.
    const settlementDelayed = checkedOutConfirmed.filter((r) => {
      const payoutDue = new Date(r.checkOut.getFullYear(), r.checkOut.getMonth() + 1, 25);
      return payoutDue <= now;
    }).length;

    // 이번 달 쿠폰 할인액(사이트 부담). 매출 추이 차트·/admin/revenue의
    // "실제 순수익"과 같은 기준 — 결제 완료(PAID) 시점이 이번 달인 예약 중
    // 쿠폰이 적용된 건의 discount 합계.
    const monthCouponRows = await this.prisma.$queryRaw<{ total: bigint | number | null }[]>`
      SELECT COALESCE(SUM(r."discount"), 0) AS total
      FROM "Reservation" r
      JOIN "Payment" p ON p."reservationId" = r.id
      WHERE p.status = 'PAID'
        AND r."couponId" IS NOT NULL
        AND p."createdAt" >= ${monthStart}
    `;
    const monthCouponDiscount = Number(monthCouponRows[0]?.total ?? 0);

    return {
      today: {
        reservations: { value: todayReservations, delta: delta(todayReservations, ydayReservations) },
        newUsers: { value: todayNewUsers, delta: delta(todayNewUsers, ydayNewUsers) },
        newHosts: { value: todayNewHosts, delta: delta(todayNewHosts, ydayNewHosts) },
        inquiries: { value: todayInquiries, delta: delta(todayInquiries, ydayInquiries) },
        reports: { value: todayReports, delta: delta(todayReports, ydayReports) },
        cancels: { value: todayCancels, delta: delta(todayCancels, ydayCancels) },
      },
      month: {
        revenue: monthRevenue,
        // 순수익 = 수수료 수익(매출의 5%) - 쿠폰 할인액. 차트와 같은 정의.
        netProfit: Math.round(monthRevenue * 0.05) - monthCouponDiscount,
      },
      totals: {
        hosts: hostCount,
        avgRating: ratingAgg._avg.rating
          ? Math.round(ratingAgg._avg.rating * 100) / 100
          : null,
      },
      reservationStatus: {
        pendingPayment: statusCount["PENDING_PAYMENT"] ?? 0,
        confirmed: statusCount["CONFIRMED"] ?? 0,
        completed: statusCount["COMPLETED"] ?? 0,
        cancelled: sumStatus("CANCELLED_BY_GUEST", "CANCELLED_BY_HOST"),
        noShow: statusCount["NO_SHOW"] ?? 0,
      },
      settlementDelayed,
      kpiDelta: {
        revenue: revenueDeltaPct,
        members: membersDeltaPct,
        hosts: hostsDeltaPct,
        rooms: roomsDeltaPct,
      },
    };
  }

  // all reservations (관리자용 예약 조회)
  // Optional status filter; newest first; simple offset pagination. Joins the
  // room name and guest so the admin table can show who booked what without
  // extra lookups.
  async reservations(status?: string, take = 50, skip = 0) {
    const where = status ? { status: status as any } : {};
    const [rows, total] = await Promise.all([
      this.prisma.reservation.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take,
        skip,
        select: {
          id: true,
          status: true,
          checkIn: true,
          checkOut: true,
          months: true,
          totalDueNow: true,
          createdAt: true,
          room: { select: { id: true, name: true } },
          guest: { select: { id: true, name: true, email: true } },
        },
      }),
      this.prisma.reservation.count({ where }),
    ]);
    return { rows, total, take, skip };
  }

  // monthly revenue + reservation counts (통계/매출 월별 추이)
  // Aggregates the last `months` calendar months (default 6) in the DB with
  // date_trunc, so the admin charts show real data instead of the lib/admin
  // mock. Returns one row per month, oldest→newest, with zero-filled gaps.
  // 매출 관리 페이지의 차트 전용 — 일/주/월 토글로 매출·순수익을 같은
  // 스케일(원)로 같이 보여준다. monthlyTrend()(6개월 고정, 카드용 총합
  // 계산)와는 별개 — 거긴 요약 카드 계산에 계속 쓰인다.
  async revenueTrendByGranularity(granularity: "day" | "week" | "month") {
    const now = new Date();
    const bucket = granularity;
    const periods = granularity === "day" ? 31 : granularity === "week" ? 8 : 6;
    const msPerPeriod =
      granularity === "day" ? 86_400_000 : granularity === "week" ? 7 * 86_400_000 : 30 * 86_400_000;
    const start = new Date(now.getTime() - periods * msPerPeriod);

    const [paymentRows, reservationRows, couponRows] = await Promise.all([
      this.prisma.$queryRawUnsafe<{ bucket: Date; paid: bigint }[]>(
        `SELECT date_trunc('${bucket}', "createdAt") AS bucket,
            COALESCE(SUM(CASE WHEN "status" = 'PAID' THEN "amount" ELSE 0 END), 0) AS paid
     FROM "Payment"
     WHERE "createdAt" >= $1
     GROUP BY 1
     ORDER BY 1`,
        start,
      ),
      this.prisma.$queryRawUnsafe<{ bucket: Date; count: bigint }[]>(
        `SELECT date_trunc('${bucket}', "createdAt") AS bucket, COUNT(*) AS count
     FROM "Reservation"
     WHERE "createdAt" >= $1
     GROUP BY 1
     ORDER BY 1`,
        start,
      ),
      // 쿠폰 할인액도 같은 버킷으로 — /admin/revenue의 "실제 순수익"(수수료 -
      // 쿠폰 할인액)이랑 같은 정의를 여기서도 쓴다. Payment 기준으로 묶어야
      // 위 매출 집계랑 같은 시점 기준으로 맞는다.
      this.prisma.$queryRawUnsafe<{ bucket: Date; discount: bigint }[]>(
        `SELECT date_trunc('${bucket}', p."createdAt") AS bucket,
            COALESCE(SUM(r."discount"), 0) AS discount
     FROM "Reservation" r
     JOIN "Payment" p ON p."reservationId" = r.id
     WHERE p.status = 'PAID' AND r."couponId" IS NOT NULL AND p."createdAt" >= $1
     GROUP BY 1
     ORDER BY 1`,
        start,
      ),
    ]);

    // 일/주는 "월-일"까지, 월은 "연-월"까지만 키에 넣는다 — 그 단위보다
    // 더 세밀한 시각 차이는 같은 버킷으로 취급하겠다는 뜻이라, 시/분 단위
    // 타임존 오차는 여기서 자연스럽게 흡수된다.
    const key = (d: Date) =>
      granularity === "month"
        ? `${d.getFullYear()}-${d.getMonth()}`
        : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    // const paidByBucket = new Map(paymentRows.map((r) => [key(new Date(r.bucket)), Number(r.paid)]));
    // const reservationsByBucket = new Map(reservationRows.map((r) => [key(new Date(r.bucket)), Number(r.count)]));
    const paidByBucket = new Map(paymentRows.map((r) => [key(new Date(r.bucket)), Number(r.paid)]));
    const reservationsByBucket = new Map(reservationRows.map((r) => [key(new Date(r.bucket)), Number(r.count)]));
    const couponByBucket = new Map(couponRows.map((r) => [key(new Date(r.bucket)), Number(r.discount)]));

    const trend: {
      label: string;
      day: number;
      revenue: number;
      reservations: number;
      commission: number;
      netProfit: number;
    }[] = [];
    for (let i = periods - 1; i >= 0; i--) {
      let d: Date;
      if (granularity === "month") {
        d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      } else if (granularity === "week") {
        const w = new Date(now.getTime() - i * 7 * 86_400_000);
        const dow = (w.getDay() + 6) % 7; // 월요일=0으로 맞춤
        d = new Date(w.getFullYear(), w.getMonth(), w.getDate() - dow);
      } else {
        const day = new Date(now.getTime() - i * 86_400_000);
        d = new Date(day.getFullYear(), day.getMonth(), day.getDate());
      }
      const label =
        granularity === "month" ? `${d.getMonth() + 1}월` : granularity === "day" ? `${d.getDate()}일` : `${d.getMonth() + 1}/${d.getDate()}`;
      const revenue = paidByBucket.get(key(d)) ?? 0;
      // 수수료 = 매출의 5%(플랫폼 정책). 순수익 = 수수료 - 쿠폰 할인액으로,
      // 대시보드 KPI의 "이번 달 순수익"과 같은 정의다.
      const commission = Math.round(revenue * 0.05);
      const couponDiscount = couponByBucket.get(key(d)) ?? 0;
      trend.push({
        label,
        day: d.getDate(),
        revenue,
        reservations: reservationsByBucket.get(key(d)) ?? 0,
        commission,
        // /admin/revenue의 "실제 순수익"과 같은 정의: 수수료 수익 - 쿠폰
        // 할인액(사이트 부담). 쿠폰 할인이 수수료보다 크면 음수가 될 수 있고,
        // 이건 실제로 그 기간에 손해를 봤다는 뜻이라 그대로 보여준다.
        netProfit: commission - couponDiscount,
      });
    }
    return trend;
  }

  // 매출 관리 페이지 — 정산 지연 내역 목록. dashboardSummary()의
  // settlementDelayed 건수랑 같은 기준(체크아웃 + 정산예정일 둘 다 지남,
  // status는 여전히 CONFIRMED)으로 실제 어떤 예약들인지 보여준다.
  async settlementDelayedList() {
    const now = new Date();
    const candidates = await this.prisma.reservation.findMany({
      where: { status: "CONFIRMED", checkOut: { lte: now } },
      select: {
        id: true,
        checkOut: true,
        monthlyRent: true,
        months: true,
        room: { select: { name: true, host: { select: { name: true } } } },
        guest: { select: { name: true } },
      },
      orderBy: { checkOut: "asc" },
    });

    return candidates
      .map((r) => {
        const payoutDue = new Date(r.checkOut.getFullYear(), r.checkOut.getMonth() + 1, 25);
        const daysOverdue = Math.floor((now.getTime() - payoutDue.getTime()) / 86_400_000);
        return {
          reservationId: r.id,
          roomName: r.room.name.trim(),
          hostName: r.room.host.name,
          guestName: r.guest.name,
          checkOut: r.checkOut,
          payoutDue,
          amount: Math.round(r.monthlyRent * r.months * 0.95),
          daysOverdue,
        };
      })
      .filter((r) => r.daysOverdue >= 0)
      .sort((a, b) => b.daysOverdue - a.daysOverdue);
  }

  // 정산 지연 내역 표의 "처리 완료" 버튼 — CONFIRMED(체크아웃 지났는데
  // 아직 정산 안 된 상태)를 COMPLETED로 바꿔서 지연 목록에서 빠지게
  // 한다. 이미 CONFIRMED가 아니면(중복 클릭 등) 에러로 막는다.
  async markSettlementComplete(reservationId: string) {
    const found = await this.prisma.reservation.findUnique({
      where: { id: reservationId },
      select: { id: true, status: true },
    });
    if (!found) {
      throw new NotFoundException({
        code: "RESERVATION_NOT_FOUND",
        message: "예약을 찾을 수 없습니다.",
      });
    }
    if (found.status !== "CONFIRMED") {
      throw new BadRequestException({
        code: "NOT_CONFIRMED",
        message: "확정(CONFIRMED) 상태인 예약만 처리 완료할 수 있어요.",
      });
    }
    return this.prisma.reservation.update({
      where: { id: reservationId },
      data: { status: "COMPLETED" },
    });
  }

  async monthlyTrend(months = 6) {
    // Start of the window: first day of the month, (months-1) months ago.
    const now = new Date();
    const start = new Date(now.getFullYear(), now.getMonth() - (months - 1), 1);

    // Revenue = sum of PAID payments per month. Refunds tracked separately.
    const revenueRows = await this.prisma.$queryRaw<
      { month: Date; paid: bigint; refunded: bigint }[]
    >`
      SELECT date_trunc('month', "createdAt") AS month,
             COALESCE(SUM(CASE WHEN "status" = 'PAID' THEN "amount" ELSE 0 END), 0) AS paid,
             COALESCE(SUM(CASE WHEN "status" = 'REFUNDED' THEN "amount" ELSE 0 END), 0) AS refunded
      FROM "Payment"
      WHERE "createdAt" >= ${start}
      GROUP BY 1
      ORDER BY 1
    `;

    // Reservation counts per month.
    const reservationRows = await this.prisma.$queryRaw<
      { month: Date; count: bigint }[]
    >`
      SELECT date_trunc('month', "createdAt") AS month, COUNT(*) AS count
      FROM "Reservation"
      WHERE "createdAt" >= ${start}
      GROUP BY 1
      ORDER BY 1
    `;

    // 쿠폰 할인액 — 실제로 결제가 완료된(PAID) 예약 중, 쿠폰이 적용된
    // 건들의 discount 합계. 사이트가 대신 부담하는 금액이라, GMV/수수료
    // 랑 구분해서 따로 보여준다. Reservation에 쿠폰 사용 시점의 할인
    // 금액이 이미 저장돼 있어서(discount 컬럼) 새 집계 테이블 없이도
    // 바로 합산할 수 있다.
    const couponAgg = await this.prisma.$queryRaw<{ total: bigint | null }[]>`
      SELECT SUM(r."discount") AS total
      FROM "Reservation" r
      JOIN "Payment" p ON p."reservationId" = r.id
      WHERE p.status = 'PAID'
        AND r."couponId" IS NOT NULL
        AND r."createdAt" >= ${start}
    `;
    const couponDiscount = couponAgg[0]?.total ? Number(couponAgg[0].total) : 0;

    // Index DB results by "YYYY-M" so we can zero-fill missing months.
    const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}`;
    const revByMonth = new Map(
      revenueRows.map((r) => [key(new Date(r.month)), r]),
    );
    const resByMonth = new Map(
      reservationRows.map((r) => [key(new Date(r.month)), r]),
    );

    const trend: {
      month: string;
      revenue: number;
      refunds: number;
      reservations: number;
    }[] = [];
    for (let i = 0; i < months; i++) {
      const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
      const rev = revByMonth.get(key(d));
      const res = resByMonth.get(key(d));
      trend.push({
        month: `${d.getMonth() + 1}월`,
        revenue: rev ? Number(rev.paid) : 0,
        refunds: rev ? Number(rev.refunded) : 0,
        reservations: res ? Number(res.count) : 0,
      });
    }

    // Totals across the window for the summary cards.
    const gmv = trend.reduce((s, t) => s + t.revenue, 0);
    const refunds = trend.reduce((s, t) => s + t.refunds, 0);
    const commission = Math.round(gmv * 0.05);
    return {
      gmv,
      commission,
      payouts: gmv - commission,
      refunds,
      couponDiscount,
      trend,
    };
  }

  // ── Notices (공지 CRUD) ──
  listNotices() {
    // Pinned first, then newest. Admin list shows everything.
    return this.prisma.notice.findMany({
      orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
    });
  }

  createNotice(data: { title: string; body: string; pinned?: boolean }) {
    return this.prisma.notice.create({
      data: {
        title: data.title,
        body: data.body,
        pinned: data.pinned ?? false,
      },
    });
  }

  async updateNotice(
    id: string,
    data: { title?: string; body?: string; pinned?: boolean },
  ) {
    await this.ensureNotice(id);
    return this.prisma.notice.update({
      where: { id },
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.body !== undefined ? { body: data.body } : {}),
        ...(data.pinned !== undefined ? { pinned: data.pinned } : {}),
      },
    });
  }

  async deleteNotice(id: string) {
    await this.ensureNotice(id);
    await this.prisma.notice.delete({ where: { id } });
    return { ok: true };
  }

  private async ensureNotice(id: string) {
    const found = await this.prisma.notice.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) {
      throw new NotFoundException({
        code: "NOTICE_NOT_FOUND",
        message: "공지를 찾을 수 없어요.",
      });
    }
  }

  // ── Banners (배너 CRUD) ──
  // Admin list shows everything; the public home shows only active ones.
  listBanners() {
    return this.prisma.banner.findMany({
      orderBy: [{ order: "asc" }, { createdAt: "desc" }],
    });
  }

  listActiveBanners() {
    return this.prisma.banner.findMany({
      where: { active: true },
      orderBy: [{ order: "asc" }, { createdAt: "desc" }],
    });
  }

  async createBanner(data: {
    title: string;
    color: string;
    position?: typeof HOME_BANNER_POSITION;
    linkUrl?: string | null;
    imageUrl?: string | null;
    active?: boolean;
  }) {
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.banner.findMany({
        where: { position: HOME_BANNER_POSITION },
        orderBy: [{ order: "asc" }, { createdAt: "asc" }],
        select: { id: true },
      });

      if (current.length >= MAX_HOME_BANNERS) {
        throw new BadRequestException(
          "기본 배너를 포함해 메인 배너는 최대 5장까지 노출할 수 있습니다.",
        );
      }

      await Promise.all(
        current.map((banner, index) =>
          tx.banner.update({
            where: { id: banner.id },
            data: { order: index + 1 },
          }),
        ),
      );

      return tx.banner.create({
        data: {
          title: data.title,
          color: data.color,
          position: HOME_BANNER_POSITION,
          linkUrl: data.linkUrl ?? null,
          imageUrl: data.imageUrl ?? null,
          active: data.active ?? true,
          order: current.length + 1,
        },
      });
    });
  }

  async reorderBanners(ids: string[]) {
    const current = await this.prisma.banner.findMany({
      where: { position: HOME_BANNER_POSITION },
      select: { id: true },
    });
    const currentIds = new Set(current.map((banner) => banner.id));
    const requestedIds = new Set(ids);

    if (
      ids.length !== current.length ||
      requestedIds.size !== ids.length ||
      ids.some((id) => !currentIds.has(id))
    ) {
      throw new BadRequestException(
        "현재 메인 배너 목록과 순서 변경 요청이 일치하지 않습니다. 새로고침 후 다시 시도해주세요.",
      );
    }

    await this.prisma.$transaction(
      ids.map((id, index) =>
        this.prisma.banner.update({
          where: { id },
          data: { order: index + 1 },
        }),
      ),
    );

    return this.listBanners();
  }

  async updateBanner(
    id: string,
    data: {
      title?: string;
      color?: string;
      position?: string;
      linkUrl?: string | null;
      imageUrl?: string | null;
      active?: boolean;
      order?: number;
    },
  ) {
    await this.ensureBanner(id);
    return this.prisma.banner.update({
      where: { id },
      data: {
        ...(data.title !== undefined ? { title: data.title } : {}),
        ...(data.color !== undefined ? { color: data.color } : {}),
        ...(data.position !== undefined ? { position: data.position } : {}),
        ...(data.linkUrl !== undefined ? { linkUrl: data.linkUrl } : {}),
        ...(data.imageUrl !== undefined ? { imageUrl: data.imageUrl } : {}),
        ...(data.active !== undefined ? { active: data.active } : {}),
        ...(data.order !== undefined ? { order: data.order } : {}),
      },
    });
  }

  async deleteBanner(id: string) {
    await this.ensureBanner(id);
    await this.prisma.$transaction(async (tx) => {
      await tx.banner.delete({ where: { id } });
      const remaining = await tx.banner.findMany({
        where: { position: HOME_BANNER_POSITION },
        orderBy: [{ order: "asc" }, { createdAt: "asc" }],
        select: { id: true },
      });
      await Promise.all(
        remaining.map((banner, index) =>
          tx.banner.update({
            where: { id: banner.id },
            data: { order: index + 1 },
          }),
        ),
      );
    });
    return { ok: true };
  }

  private async ensureBanner(id: string) {
    const found = await this.prisma.banner.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) {
      throw new NotFoundException({
        code: "BANNER_NOT_FOUND",
        message: "배너를 찾을 수 없어요.",
      });
    }
  }

  // ── Coupons (쿠폰 관리) ──
  // The discount math + validation already live in reservations (couponDiscount
  // / assertCouponUsable). Admins were missing a way to CREATE and LIST coupons,
  // which is what these add. "Active" is derived from the validity window and
  // remaining usage rather than a stored flag.
  async listCoupons() {
    const rows = await this.prisma.coupon.findMany({
      where: { kind: "GENERAL", ownerId: null },
      orderBy: { validTo: "desc" },
    });
    const now = new Date();
    return rows.map((c) => ({
      ...c,
      // Derived status: within the window and not exhausted.
      active:
        now >= c.validFrom &&
        now <= c.validTo &&
        (c.usageLimit == null || c.usedCount < c.usageLimit),
    }));
  }

  createCoupon(data: {
    code: string;
    type: "FIXED" | "PERCENT";
    value: number;
    maxDiscount?: number | null;
    minSpend?: number;
    validFrom: string;
    validTo: string;
    usageLimit?: number | null;
  }) {
    return this.prisma.coupon.create({
      data: {
        code: data.code,
        type: data.type,
        value: data.value,
        maxDiscount: data.maxDiscount ?? null,
        minSpend: data.minSpend ?? 0,
        validFrom: new Date(data.validFrom),
        validTo: new Date(data.validTo),
        usageLimit: data.usageLimit ?? null,
        kind: "GENERAL",
        ownerId: null,
      },
    });
  }

  async updateCoupon(
    id: string,
    data: {
      type?: "FIXED" | "PERCENT";
      value?: number;
      maxDiscount?: number | null;
      minSpend?: number;
      validFrom?: string;
      validTo?: string;
      usageLimit?: number | null;
    },
  ) {
    const found = await this.prisma.coupon.findUnique({
      where: { id },
      select: { id: true, usedCount: true, kind: true },
    });
    if (!found) {
      throw new NotFoundException({
        code: "COUPON_NOT_FOUND",
        message: "쿠폰을 찾을 수 없습니다.",
      });
    }
    // 이 화면은 관리자가 만드는 공용(GENERAL) 쿠폰 전용이다 — 생일 쿠폰은
    // birthday-coupon.module.ts가 개인별로 발급하는 것이라 여기서 잘못
    // 건드리면 안 된다.
    if (found.kind !== "GENERAL") {
      throw new BadRequestException({
        code: "NOT_A_GENERAL_COUPON",
        message: "공용 쿠폰만 여기서 수정할 수 있어요.",
      });
    }
    // 사용 한도를 이미 쓰인 횟수보다 낮게 줄이면 "usedCount > usageLimit"인
    // 모순된 상태가 되고, active 판정(listCoupons)이 헷갈리게 된다.
    if (
      data.usageLimit != null &&
      data.usageLimit < found.usedCount
    ) {
      throw new BadRequestException({
        code: "USAGE_LIMIT_BELOW_USED",
        message: `이미 ${found.usedCount}명이 사용해서, 그보다 낮은 한도로는 줄일 수 없어요.`,
      });
    }
    const updated = await this.prisma.coupon.update({
      where: { id },
      data: {
        ...(data.type !== undefined && { type: data.type }),
        ...(data.value !== undefined && { value: data.value }),
        ...(data.maxDiscount !== undefined && { maxDiscount: data.maxDiscount }),
        ...(data.minSpend !== undefined && { minSpend: data.minSpend }),
        ...(data.validFrom !== undefined && { validFrom: new Date(data.validFrom) }),
        ...(data.validTo !== undefined && { validTo: new Date(data.validTo) }),
        ...(data.usageLimit !== undefined && { usageLimit: data.usageLimit }),
      },
    });
    // listCoupons()랑 같은 파생(derived) 필드를 붙여서 리턴한다 — 프론트가
    // 이 응답으로 목록의 해당 항목을 그대로 교체하는데, active가 없으면
    // (undefined는 falsy라서) 방금 수정한 쿠폰이 무조건 "만료/소진"으로
    // 보였다. prisma.coupon.update()는 원본 컬럼만 주지, listCoupons()가
    // 계산해서 붙이는 active 같은 파생 필드는 안 준다.
    const now = new Date();
    return {
      ...updated,
      active:
        now >= updated.validFrom &&
        now <= updated.validTo &&
        (updated.usageLimit == null || updated.usedCount < updated.usageLimit),
    };
  }

  async deleteCoupon(id: string) {
    const found = await this.prisma.coupon.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!found) {
      throw new NotFoundException({
        code: "COUPON_NOT_FOUND",
        message: "쿠폰을 찾을 수 없어요.",
      });
    }
    await this.prisma.coupon.delete({ where: { id } });
    return { ok: true };
  }
}

const suspendSchema = z.object({ suspended: z.boolean() });
const verifySchema = z.object({ verified: z.boolean() });
const roleSchema = z.object({ role: z.enum(["GUEST", "HOST", "ADMIN"]) });
const publishSchema = z.object({ published: z.boolean() });
const reportStatusSchema = z.object({
  status: z.enum(["RECEIVED", "IN_REVIEW", "RESOLVED"]),
});
const reportNotifySchema = z.object({
  target: z.enum(["REPORTER", "REPORTED"]),
  message: z.string().trim().max(500).optional(),
});

// 관리자 API — all routes require ADMIN role.
@Controller("admin")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
export class AdminController {
  constructor(private readonly admin: AdminService) { }

  @Get("stats")
  stats() {
    return this.admin.stats();
  }

  @Get("dashboard/summary")
  dashboardSummary() {
    return this.admin.dashboardSummary();
  }

  // 쿼리: q(이름/이메일 검색), role, tier, sortBy, sortOrder, page, pageSize
  @Get("members")
  members(@Query() query: any) {
    return this.admin.members({
      q: query.q,
      role: query.role,
      tier: query.tier,
      sortBy: query.sortBy,
      sortOrder: query.sortOrder,
      page: query.page ? Number(query.page) : undefined,
      pageSize: query.pageSize ? Number(query.pageSize) : undefined,
    });
  }

  // PATCH /admin/members/:id/verify — 신원 확인 표시 토글
  @Patch("members/:id/verify")
  setVerified(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(verifySchema))
    dto: z.infer<typeof verifySchema>,
  ) {
    return this.admin.setVerified(id, dto.verified);
  }

  // PATCH /admin/members/:id/role — 역할 변경 (게스트 ↔ 호스트 ↔ 관리자)
  @Patch("members/:id/role")
  setRole(
    @Req() req: any,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(roleSchema)) dto: z.infer<typeof roleSchema>,
  ) {
    return this.admin.setRole(req.user.id, id, dto.role);
  }

  @Patch("members/:id/suspend")
  suspend(
    @Req() req: any,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(suspendSchema)) dto: any,
  ) {
    return this.admin.setSuspended(req.user.id, id, dto.suspended);
  }

  @Get("rooms/pending")
  pending() {
    return this.admin.pendingRooms();
  }

  // GET /admin/rooms/published — 게시중 숙소 (별점 낮은 순)
  // 쿼리: buildingType, rentalUnit, nickname(호스트 검색), page, pageSize
  @Get("rooms/published")
  publishedList(@Query() q: any) {
    return this.admin.publishedRooms({
      buildingType: q.buildingType,
      rentalUnit: q.rentalUnit,
      nickname: q.nickname,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined,
    });
  }

  @Patch("rooms/:id/publish")
  publish(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(publishSchema)) dto: any,
  ) {
    return this.admin.setPublished(id, dto.published);
  }

  // DELETE /admin/rooms/:id — reject a pending submission
  @Delete("rooms/:id")
  reject(@Param("id") id: string) {
    return this.admin.rejectRoom(id);
  }

  // GET /admin/trash — 소프트 삭제된 게시글/댓글
  @Get("trash")
  trash() {
    return this.admin.trash();
  }

  @Patch("trash/posts/:id/restore")
  restorePost(@Param("id") id: string) {
    return this.admin.restorePost(id);
  }

  @Patch("trash/comments/:id/restore")
  restoreComment(@Param("id") id: string) {
    return this.admin.restoreComment(id);
  }

  @Get("reports")
  reports(
    @Query("status") status?: string,
    @Query("take") take?: string,
    @Query("skip") skip?: string,
  ) {
    return this.admin.reports(
      status,
      take ? Number(take) : undefined,
      skip ? Number(skip) : undefined,
    );
  }

  @Patch("reports/:id")
  reportStatus(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(reportStatusSchema)) dto: any,
  ) {
    return this.admin.setReportStatus(id, dto.status);
  }

  // GET /admin/reports/:id/context — 신고자/피신고자 계정 + 연결된 채팅 위치
  @Get("reports/:id/context")
  reportContext(@Param("id") id: string) {
    return this.admin.reportContext(id);
  }

  // POST /admin/reports/:id/notify — 신고자/피신고자에게 처리 알림 전송
  @Post("reports/:id/notify")
  notifyReport(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(reportNotifySchema))
    dto: z.infer<typeof reportNotifySchema>,
  ) {
    return this.admin.notifyReportParties(id, dto.target, dto.message);
  }

  // GET /admin/chat/rooms/:id — 신고된 메시지가 속한 채팅방 전체 보기
  @Get("chat/rooms/:id")
  roomChat(@Param("id") id: string) {
    return this.admin.roomChat(id);
  }

  // GET /admin/chat/direct/:id — 신고된 메시지가 속한 1:1 다이렉트 대화 전체 보기
  @Get("chat/direct/:id")
  directChat(@Param("id") id: string) {
    return this.admin.directChat(id);
  }

  // GET /admin/reservations?status=&take=&skip=
  @Get("reservations")
  reservations(
    @Query("status") status?: string,
    @Query("take") take?: string,
    @Query("skip") skip?: string,
  ) {
    return this.admin.reservations(
      status,
      take ? Number(take) : undefined,
      skip ? Number(skip) : undefined,
    );
  }

  // GET /admin/revenue/monthly?months=6
  @Get("revenue/monthly")
  monthlyTrend(@Query("months") months?: string) {
    return this.admin.monthlyTrend(months ? Number(months) : undefined);
  }

  // GET /admin/revenue/settlement-delayed
  @Get("revenue/settlement-delayed")
  settlementDelayedList() {
    return this.admin.settlementDelayedList();
  }

  // PATCH /admin/revenue/settlement-delayed/:id/complete
  @Patch("revenue/settlement-delayed/:id/complete")
  markSettlementComplete(@Param("id") id: string) {
    return this.admin.markSettlementComplete(id);
  }

  // GET /admin/revenue-trend-v2?granularity=day|week|month — 매출 관리
  // 페이지 차트 전용(토글 가능).
  @Get("revenue-trend-v2")
  revenueTrendV2(@Query("granularity") granularity?: string) {
    const g = granularity === "day" || granularity === "week" || granularity === "month" ? granularity : "day";
    return this.admin.revenueTrendByGranularity(g);
  }

  // ── Notices (공지 관리) ──
  @Get("notices")
  listNotices() {
    return this.admin.listNotices();
  }

  @Post("notices")
  createNotice(
    @Body(new ZodValidationPipe(noticeCreateSchema))
    dto: z.infer<typeof noticeCreateSchema>,
  ) {
    return this.admin.createNotice(dto);
  }

  @Patch("notices/:id")
  updateNotice(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(noticeUpdateSchema))
    dto: z.infer<typeof noticeUpdateSchema>,
  ) {
    return this.admin.updateNotice(id, dto);
  }

  @Delete("notices/:id")
  deleteNotice(@Param("id") id: string) {
    return this.admin.deleteNotice(id);
  }

  // ── Banners (배너 관리) ──
  @Get("banners")
  listBanners() {
    return this.admin.listBanners();
  }

  @Post("banners")
  createBanner(
    @Body(new ZodValidationPipe(bannerCreateSchema))
    dto: z.infer<typeof bannerCreateSchema>,
  ) {
    return this.admin.createBanner(dto);
  }

  @Patch("banners/reorder")
  reorderBanners(
    @Body(new ZodValidationPipe(bannerReorderSchema))
    dto: z.infer<typeof bannerReorderSchema>,
  ) {
    return this.admin.reorderBanners(dto.ids);
  }

  @Patch("banners/:id")
  updateBanner(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(bannerUpdateSchema))
    dto: z.infer<typeof bannerUpdateSchema>,
  ) {
    return this.admin.updateBanner(id, dto);
  }

  @Delete("banners/:id")
  deleteBanner(@Param("id") id: string) {
    return this.admin.deleteBanner(id);
  }

  // ── Coupons (쿠폰 관리) ──
  @Get("coupons")
  listCoupons() {
    return this.admin.listCoupons();
  }

  @Post("coupons")
  createCoupon(
    @Body(new ZodValidationPipe(couponCreateSchema))
    dto: z.infer<typeof couponCreateSchema>,
  ) {
    return this.admin.createCoupon(dto);
  }

  @Patch("coupons/:id")
  updateCoupon(
    @Param("id") id: string,
    @Body(new ZodValidationPipe(couponUpdateSchema))
    dto: z.infer<typeof couponUpdateSchema>,
  ) {
    return this.admin.updateCoupon(id, dto);
  }

  @Delete("coupons/:id")
  deleteCoupon(@Param("id") id: string) {
    return this.admin.deleteCoupon(id);
  }
}

// Public (no auth): notices for the notices page / home.
@Controller("notices")
export class PublicNoticeController {
  constructor(private readonly admin: AdminService) { }

  // GET /notices — anyone can read notices.
  @Get()
  list() {
    return this.admin.listNotices();
  }
}

// Public (no auth): active banners for the home screen.
@Controller("banners")
export class PublicBannerController {
  constructor(private readonly admin: AdminService) { }

  // GET /banners — active banners only, ordered.
  @Get()
  list() {
    return this.admin.listActiveBanners();
  }
}

@Module({
  imports: [NotificationsModule],
  controllers: [
    AdminController,
    PublicNoticeController,
    PublicBannerController,
  ],
  providers: [AdminService],
})
export class AdminModule { }
