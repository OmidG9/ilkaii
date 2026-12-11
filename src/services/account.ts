import { prisma } from "@/lib/db";
import { Errors } from "@/lib/errors";
import { audit } from "@/lib/audit";
import { toToman } from "@/lib/money";
import { computeReturnableLines, hasOpenReturnWindow, isReturnEligibleStatus } from "@/lib/returns";
import type { z } from "zod";
import type { addressSchema, profileSchema, reviewSchema, returnSchema } from "@/lib/validation";

type AddressInput = z.infer<typeof addressSchema>;
type ProfileInput = z.infer<typeof profileSchema>;
type ReviewInput = z.infer<typeof reviewSchema>;
type ReturnInput = z.infer<typeof returnSchema>;

export async function getProfile(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, phone: true, firstName: true, lastName: true, email: true, avatar: true, createdAt: true, role: true, marketingOptIn: true },
  });
  if (!user) throw Errors.notFound("کاربر یافت نشد");
  return user;
}

export async function updateProfile(userId: string, input: ProfileInput) {
  return prisma.user.update({ where: { id: userId }, data: input, select: { id: true, phone: true, firstName: true, lastName: true, email: true, marketingOptIn: true } });
}

export async function listAddresses(userId: string) {
  return prisma.address.findMany({ where: { userId }, orderBy: [{ isDefault: "desc" }, { createdAt: "desc" }] });
}

export async function createAddress(userId: string, input: AddressInput) {
  await prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
    await tx.address.create({ data: { ...input, userId } });
  });
  return listAddresses(userId);
}

export async function updateAddress(userId: string, addressId: string, input: Partial<AddressInput>) {
  const existing = await prisma.address.findFirst({ where: { id: addressId, userId } });
  if (!existing) throw Errors.notFound("آدرس یافت نشد");
  await prisma.$transaction(async (tx) => {
    if (input.isDefault) await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
    await tx.address.update({ where: { id: addressId }, data: input });
  });
  return listAddresses(userId);
}

export async function deleteAddress(userId: string, addressId: string) {
  const result = await prisma.address.deleteMany({ where: { id: addressId, userId } });
  if (!result.count) throw Errors.notFound("آدرس یافت نشد");
  return listAddresses(userId);
}

export async function listUserOrders(userId: string, page = 1, pageSize = 10) {
  const [total, orders] = await prisma.$transaction([
    prisma.order.count({ where: { userId } }),
    prisma.order.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        items: { select: { productName: true, quantity: true, imageUrl: true, lineTotal: true } },
        statusHistory: { where: { toStatus: "DELIVERED" }, orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true } },
      },
    }),
  ]);
  return {
    items: orders.map(({ statusHistory, ...order }) => ({
      ...order,
      total: toToman(order.totalAmount),
      items: order.items.map((i) => ({ ...i, lineTotal: toToman(i.lineTotal) })),
      returnWindowOpen: hasOpenReturnWindow(order.status, statusHistory[0]?.createdAt ?? null),
    })),
    total,
    page,
    pageCount: Math.max(1, Math.ceil(total / pageSize)),
  };
}

export async function getUserOrder(userId: string, orderNumber: string) {
  const order = await prisma.order.findFirst({
    where: { orderNumber, userId },
    include: {
      items: true,
      payments: { select: { provider: true, status: true, reference: true, createdAt: true } },
      shipments: true,
      statusHistory: { orderBy: { createdAt: "asc" } },
      returnRequests: {
        orderBy: { createdAt: "desc" },
        include: { items: { select: { orderItemId: true, quantity: true } } },
      },
      refunds: {
        orderBy: { createdAt: "desc" },
        select: { id: true, amount: true, status: true, reference: true, createdAt: true },
      },
    },
  });
  if (!order) throw Errors.notFound("سفارش یافت نشد");
  return {
    ...order,
    subtotal: toToman(order.subtotal),
    discount: toToman(order.discountAmount),
    shipping: toToman(order.shippingCost),
    total: toToman(order.totalAmount),
    items: order.items.map((item) => ({ ...item, unitPrice: toToman(item.unitPrice), lineTotal: toToman(item.lineTotal) })),
    refunds: order.refunds.map((refund) => ({ ...refund, amount: toToman(refund.amount) })),
  };
}

export async function trackOrder(orderNumber: string, phone: string) {
  const order = await prisma.order.findFirst({
    where: { orderNumber, recipientPhone: phone },
    select: {
      orderNumber: true, status: true, createdAt: true, estimatedDelivery: true, trackingNumber: true,
      statusHistory: { orderBy: { createdAt: "asc" }, select: { toStatus: true, createdAt: true, note: true } },
    },
  });
  if (!order) throw Errors.notFound("سفارشی با این مشخصات یافت نشد");
  return order;
}

export async function listWishlist(userId: string) {
  const items = await prisma.wishlistItem.findMany({
    where: { userId },
    include: {
      product: {
        select: {
          id: true, name: true, slug: true, basePrice: true, salePrice: true, availableStock: true,
          images: { where: { isPrimary: true }, take: 1, select: { url: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  return items.map((item) => ({
    id: item.id,
    productId: item.product.id,
    slug: item.product.slug,
    name: item.product.name,
    price: item.product.salePrice && toToman(item.product.salePrice) < toToman(item.product.basePrice)
      ? toToman(item.product.salePrice) : toToman(item.product.basePrice),
    image: item.product.images[0]?.url ?? null,
    available: item.product.availableStock > 0,
  }));
}

export async function toggleWishlist(userId: string, productId: string) {
  const product = await prisma.product.findFirst({ where: { id: productId, isDeleted: false, status: "ACTIVE" }, select: { id: true } });
  if (!product) throw Errors.notFound("محصول یافت نشد");
  const existing = await prisma.wishlistItem.findUnique({
    where: { userId_productId: { userId, productId } }, select: { id: true },
  });
  if (existing) {
    await prisma.wishlistItem.delete({ where: { id: existing.id } });
    return { added: false };
  }
  await prisma.wishlistItem.create({ data: { userId, productId } });
  return { added: true };
}

export async function createReview(userId: string, input: ReviewInput) {
  const purchased = await prisma.orderItem.count({
    where: {
      productId: input.productId,
      order: { userId, status: { in: ["DELIVERED", "SHIPPED", "PACKED"] } },
    },
  });
  if (!purchased) throw Errors.forbidden("فقط مشتریانی که این محصول را خریداری کردهاند می‌توانند نظر ثبت کنند");
  const review = await prisma.review.upsert({
    where: { userId_productId: { userId, productId: input.productId } },
    update: { rating: input.rating, title: input.title ?? null, comment: input.comment, isApproved: false },
    create: { userId, productId: input.productId, rating: input.rating, title: input.title ?? null, comment: input.comment, isVerified: true },
  });
  return review;
}

export async function listProductReviews(productId: string) {
  return prisma.review.findMany({
    where: { productId, isApproved: true },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: { id: true, rating: true, title: true, comment: true, createdAt: true, user: { select: { firstName: true, lastName: true } } },
  });
}

export async function listUserReviews(userId: string) {
  const reviews = await prisma.review.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    include: { product: { select: { id: true, name: true, slug: true } } },
  });
  return reviews.map((review) => ({
    id: review.id,
    rating: review.rating,
    title: review.title,
    comment: review.comment,
    isApproved: review.isApproved,
    createdAt: review.createdAt,
    product: review.product,
  }));
}

export async function createReturn(userId: string, input: ReturnInput) {
  const order = await prisma.order.findFirst({
    where: { id: input.orderId, userId },
    select: {
      id: true,
      status: true,
      items: { select: { id: true, quantity: true, productName: true } },
      statusHistory: {
        where: { toStatus: "DELIVERED" },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { createdAt: true },
      },
    },
  });
  if (!order) throw Errors.notFound("سفارش یافت نشد");
  if (!hasOpenReturnWindow(order.status, order.statusHistory[0]?.createdAt ?? null)) {
    throw Errors.badRequest(
      isReturnEligibleStatus(order.status)
        ? "مهلت ۷ روزهٔ بازگشت این سفارش به پایان رسیده است"
        : "امکان درخواست بازگشت برای این سفارش وجود ندارد",
    );
  }

  const orderItems = new Map(order.items.map((item) => [item.id, item]));
  for (const requested of input.items) {
    const item = orderItems.get(requested.orderItemId);
    if (!item) throw Errors.badRequest("یکی از اقلام انتخابی متعلق به این سفارش نیست");
    if (requested.quantity > item.quantity) {
      throw Errors.badRequest(`تعداد بازگشتی «${item.productName}» بیشتر از تعداد خریداری شده است`);
    }
  }

  // Count every non-rejected request, including legacy order-level requests
  // that have no ReturnItem rows, so a line cannot be returned twice.
  const activeRequests = await prisma.returnRequest.findMany({
    where: { orderId: order.id, status: { in: ["PENDING", "APPROVED", "COMPLETED"] } },
    select: { items: { select: { orderItemId: true, quantity: true } } },
  });
  if (activeRequests.some((request) => request.items.length === 0)) {
    throw Errors.conflict("برای این سفارش یک درخواست بازگشت در انتظار بررسی وجود دارد");
  }
  const requestedByItem = new Map<string, number>();
  for (const request of activeRequests) {
    for (const item of request.items) {
      requestedByItem.set(item.orderItemId, (requestedByItem.get(item.orderItemId) ?? 0) + item.quantity);
    }
  }
  for (const requested of input.items) {
    const item = orderItems.get(requested.orderItemId)!;
    const remaining = item.quantity - (requestedByItem.get(requested.orderItemId) ?? 0);
    if (requested.quantity > remaining) {
      throw Errors.conflict(`برای «${item.productName}» فقط ${Math.max(0, remaining)} عدد قابل بازگشت است`);
    }
  }

  await audit({ actorId: userId, action: "return.requested", entity: "Order", entityId: order.id });
  return prisma.returnRequest.create({
    data: {
      orderId: order.id,
      userId,
      reason: input.reason,
      items: {
        create: input.items.map((item) => ({ orderItemId: item.orderItemId, quantity: item.quantity })),
      },
    },
    include: {
      items: { include: { orderItem: { select: { productName: true, variantName: true, sku: true } } } },
    },
  });
}

/**
 * Orders the customer can still request a return for, with the remaining
 * quantity of every line. Used by the dedicated returns entry page.
 */
export async function listReturnableOrders(userId: string) {
  const orders = await prisma.order.findMany({
    where: { userId, status: { in: ["SHIPPED", "DELIVERED"] } },
    orderBy: { createdAt: "desc" },
    take: 30,
    select: {
      id: true,
      orderNumber: true,
      status: true,
      createdAt: true,
      items: { select: { id: true, productName: true, variantName: true, quantity: true } },
      statusHistory: {
        where: { toStatus: "DELIVERED" },
        orderBy: { createdAt: "desc" },
        take: 1,
        select: { createdAt: true },
      },
      returnRequests: {
        where: { status: { not: "REJECTED" } },
        select: { items: { select: { orderItemId: true, quantity: true } } },
      },
    },
  });

  return orders
    .filter((order) => hasOpenReturnWindow(order.status, order.statusHistory[0]?.createdAt ?? null))
    .map((order) => ({
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      createdAt: order.createdAt,
      lines: computeReturnableLines(order.items, order.returnRequests),
    }))
    .filter((order) => order.lines.some((line) => line.returnable > 0));
}

export async function listMyReturns(userId: string) {
  return prisma.returnRequest.findMany({
    where: { userId },
    orderBy: { createdAt: "desc" },
    include: {
      order: { select: { orderNumber: true, status: true } },
      items: {
        include: {
          orderItem: { select: { productName: true, variantName: true, sku: true } },
        },
      },
    },
  });
}
