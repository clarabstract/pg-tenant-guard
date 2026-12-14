import type { Sql } from 'postgres';
import { assertTenantWall, TenantWallError, type WallGap } from '../../src/index.ts';

/** The gaps `assertTenantWall` rejects with, or none when it resolves. */
export async function wallGaps(sql: Sql): Promise<WallGap[]> {
  try {
    await assertTenantWall(sql);
    return [];
  } catch (error) {
    if (error instanceof TenantWallError) return [...error.gaps];
    throw error;
  }
}
