import { getUserFromRequest } from '@/lib/auth-unified';
import { getSession, requirePermission } from '@/middleware/auth';
import {replaceRolePermissions} from "@/lib/replace-role-permissions";
import { errorResponse, successResponse, notFoundResponse } from '@/lib/api-response';
import type { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { validateOrReturn } from '@/lib/api-validation';
import { AssignPermissionsSchema } from '@/lib/api-schemas';

/**
 * POST /api/roles/[id]/permissions - 分配角色权限
 * 替换现有权限分配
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

    // 权限检查：只有拥有 settings:roles 权限的用户才能分配角色权限
    const authSession = await getSession(request);
    if (!authSession) {
      return errorResponse('未认证', 'UNAUTHORIZED', 401);
    }
    const permError = requirePermission(authSession, 'settings:roles');
    if (permError) return permError;

    const { id } = await params;
    const body = await request.json();
    const v = validateOrReturn(AssignPermissionsSchema, body);
    if (!v.success) return v.response;
    const { permissionIds } = v.data;

    const expected=body.expectedPermissionIds
    if(expected!==undefined&&(!Array.isArray(expected)||expected.some((id:unknown)=>typeof id!=='string')))
      return errorResponse('权限快照无效','INVALID',400)
    const result=await replaceRolePermissions(prisma,id,permissionIds,expected)
    if(result.status==='missing')return notFoundResponse('Role')
    if(result.status!=='ok')return errorResponse('权限已改变或不可用，请重新打开配置','CONFLICT',409)
    return successResponse(result.items)
  } catch {
    return errorResponse('保存失败，请重新加载权限后重试','INTERNAL_ERROR',500)
  }
}

/**
 * GET /api/roles/[id]/permissions - 获取角色权限列表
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
    // 检查角色是否存在
    const role = await prisma.role.findUnique({
      where: { id },
    });

    if (!role) {
      return notFoundResponse('Role');
    }

    // 获取角色权限
    const rolePermissions = await prisma.rolePermission.findMany({
      where: { roleId: id },
      include: { permission: true },
    });

    const permissions = rolePermissions.map(rp => rp.permission);

    return successResponse(permissions);
  } catch (error) {
    console.error('Error fetching role permissions:', error);
    return errorResponse('Failed to fetch permissions', 'INTERNAL_ERROR', 500);
  }
}
