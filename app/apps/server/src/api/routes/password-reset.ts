/**
 * Using a password reset link the owner made (ADR 0009 §1.5). Public: the one-time code in the
 * link is the proof, and it came to the user from the owner, outside Cloudy.
 *
 * POST /api/password-reset  body passwordResetBodySchema -> 204
 *
 * In one transaction: the link is used (exactly one request can use it), the new password hash is
 * written, and every session of the user ends. The hash is made before the transaction, and only
 * for a code that names an open link, so a stranger's guesses cost one indexed read each.
 */
import { Hono } from 'hono';
import { sql } from 'kysely';
import { passwordResetBodySchema } from '@cloudclipp/shared';
import { hashPassword } from '../../auth/index';
import { hashLinkCode, isWellFormedLinkCode, takeResetLink } from '../../auth/users';
import { retryOnDeadlock } from '../../db/index';
import { problems } from '../problem';
import { parseJson } from '../validate';
import type { AppDeps, AppEnv } from '../types';

const INVALID = 'This reset link cannot be used any more: it was used, replaced by a newer one, or has expired. Ask the owner for a new one.';

export function passwordResetRoutes(deps: AppDeps): Hono<AppEnv> {
  const r = new Hono<AppEnv>();

  r.post('/api/password-reset', async (c) => {
    const body = await parseJson(c, passwordResetBodySchema);
    if (!isWellFormedLinkCode(body.code)) throw problems.badRequest(INVALID, { code: 'reset_link_invalid' });
    const open = await deps.dbs.app
      .selectFrom('password_reset_link')
      .select('id')
      .where('code_hash', '=', hashLinkCode(body.code))
      .where('used_at', 'is', null)
      .where('expires_at', '>', sql<Date>`now(3)`)
      .executeTakeFirst();
    if (!open) throw problems.badRequest(INVALID, { code: 'reset_link_invalid' });
    const hash = await hashPassword(deps.auth, body.newPassword);
    const userId = await retryOnDeadlock(deps.dbs.app, async (trx) => {
      const user = await takeResetLink(trx, body.code);
      if (!user) throw problems.badRequest(INVALID, { code: 'reset_link_invalid' });
      const res = await trx.updateTable('account').set({ password: hash, updatedAt: new Date() }).where('userId', '=', user).where('providerId', '=', 'credential').executeTakeFirst();
      if (Number(res.numUpdatedRows) !== 1) throw problems.conflict('This account has no password to reset.', { code: 'no_password' });
      await trx.deleteFrom('session').where('userId', '=', user).execute();
      return user;
    });
    c.var.log.info({ user_id: userId }, 'password reset with a link');
    return c.body(null, 204);
  });

  return r;
}
