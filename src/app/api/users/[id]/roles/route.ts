import {roleSnapshot,auditRoleChange} from '@/lib/user-role-audit';
import {hasPermission,invalidateUserPermissionsCache} from '@/lib/permissions';
import { getUserFromRequest } from '@/lib/auth-unified';
import { errorResponse, successResponse, notFoundResponse } from '@/lib/api-response';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { validateOrReturn } from '@/lib/api-validation';
import { z } from 'zod';

/**
 * POST /api/users/[id]/roles - 分配用户角色
 * 替换现有的角色分配
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getUserFromRequest(request);
    if (!session) {
      return errorResponse('未认证，请先登录', 'UNAUTHORIZED', 401);
    }

    if (!await hasPermission(session.id, 'user:assign-role')) {
      return errorResponse('缺少分配用户角色权限', 'FORBIDDEN', 403);
    }
    const { id } = await params;
    const body = await request.json();
    const v = validateOrReturn(z.object({
      roleIds: z.array(z.string()),
      primaryRoleId: z.string().optional(), // 主角色（决定 JWT role 与默认权限展示）
    }), body);
    if (!v.success) return v.response;
    const { roleIds } = v.data;

    // 主角色兜底（2026-09-11）：未指定或不在列表中 → 取第一个，避免出现"无主角色→按 viewer 对待"的幽灵状态
    const primaryRoleId = (v.data.primaryRoleId && roleIds.includes(v.data.primaryRoleId))
      ? v.data.primaryRoleId
      : roleIds[0];

    const response = await prisma.$transaction(async tx => {
      const user = await tx.user.findUnique({ where: { id }, select: { id: true } });
      if (!user) return notFoundResponse('User');

      const ids = [...new Set(roleIds)];
      const roles = await tx.role.findMany({ where: { id: { in: ids } } });
      if (roles.length !== ids.length) {
        return errorResponse('包含无效角色', 'INVALID_ROLE', 400);
      }
      const before = await roleSnapshot(tx, id);
      const unchanged = before.length === ids.length && before.every(r =>
        ids.includes(r.roleId) && r.isPrimary === (r.roleId === primaryRoleId));
      if (!unchanged) {
        await tx.userRole.deleteMany({ where: { userId: id } });
        if (ids.length) await tx.userRole.createMany({
          data: ids.map(roleId => ({ userId: id, roleId, isPrimary: roleId === primaryRoleId })),
        });
        await auditRoleChange(tx, session.id, id, before);
      }
      return successResponse(roles, '角色分配成功');
    }, { isolationLevel: 'Serializable' });
    if (response.ok) invalidateUserPermissionsCache(id);
    return response;
  } catch (error) {
    console.error('Error assigning user roles:', error);
    return errorResponse('Failed to assign roles', 'INTERNAL_ERROR', 500);
  }
}

/**
 * GET /api/users/[id]/roles - 获取用户角色列表
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getUserFromRequest(request);
    if (!session) {
      return errorResponse('未认证，请先登录', 'UNAUTHORIZED', 401);
    }

    const { id } = await params;
    // 检查用户是否存在
    const user = await prisma.user.findUnique({
      where: { id },
    });

    if (!user) {
      return notFoundResponse('User');
    }

    // 获取用户角色
    const userRoles = await prisma.userRole.findMany({
      where: { userId: id },
      include: { role: true },
    });

    const roles = userRoles.map(ur => ({ ...ur.role, isPrimary: ur.isPrimary }));

    return successResponse(roles);
  } catch (error) {
    console.error('Error fetching user roles:', error);
    return errorResponse('Failed to fetch roles', 'INTERNAL_ERROR', 500);
  }
}
