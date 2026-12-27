import type { Sql } from 'postgres';
import { assertTenantWall, TenantWallError, type TenantWallOptions, type WallGap } from '../../src/index.ts';

/** The gaps `assertTenantWall` rejects with, or none when it resolves. */
export async function wallGaps(sql: Sql, options?: TenantWallOptions): Promise<WallGap[]> {
  try {
    await assertTenantWall(sql, options);
    return [];
  } catch (error) {
    if (error instanceof TenantWallError) return [...error.gaps];
    throw error;
  }
}
