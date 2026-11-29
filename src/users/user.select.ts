import { Prisma, User } from '@prisma/client';

export const userSafeSelect = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  role: true,
  documentType: true,
  documentNumber: true,
  emailVerifiedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

export type UserSafe = {
  [K in keyof typeof userSafeSelect]: User[K];
};

/** Los campos de `userSafeSelect` de un usuario ya leído completo. */
export function toUserSafe(user: User): UserSafe {
  const safe = {} as Record<string, unknown>;
  for (const key of Object.keys(userSafeSelect)) {
    safe[key] = user[key as keyof User];
  }
  return safe as UserSafe;
}
