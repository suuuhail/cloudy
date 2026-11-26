/**
 * Mounts one router per file (first-run.md §8). Each file uses full `/api/...` paths.
 *
 * | file                | owner              |
 * |---------------------|--------------------|
 * | me.ts               | foundation (done)  |
 * | system.ts           | foundation (done)  |
 * | app-credentials.ts  | connectors builder |
 * | channels.ts         | connectors builder |
 * | connect.ts          | connectors builder |
 * | sandbox.ts          | connectors builder |
 * | media.ts            | media builder      |
 * | pieces.ts           | engine builder     |
 * | deliveries.ts       | engine builder     |
 * | notifications.ts    | engine builder     |
 * | campaigns.ts        | labels (not engine) |
 * | users.ts            | invited users (ADR 0009), the owner only |
 * | password-reset.ts   | invited users (ADR 0009), public |
 * | api-keys.ts         | API keys (ADR 0011), the signed-in browser only |
 * | clip-submissions.ts | Content Rewards submissions (ADR 0013), Campaign tools only |
 */
import type { Hono } from 'hono';
import type { AppDeps, AppEnv } from '../types';
import { apiKeyRoutes } from './api-keys';
import { appCredentialRoutes } from './app-credentials';
import { campaignRoutes } from './campaigns';
import { campaignDetailRoutes } from './campaign-details';
import { channelRoutes } from './channels';
import { clipSubmissionRoutes } from './clip-submissions';
import { connectRoutes } from './connect';
import { deliveryRoutes } from './deliveries';
import { meRoutes } from './me';
import { mediaRoutes } from './media';
import { notificationRoutes } from './notifications';
import { passwordResetRoutes } from './password-reset';
import { pieceRoutes } from './pieces';
import { sandboxRoutes } from './sandbox';
import { systemRoutes } from './system';
import { userRoutes } from './users';

export function mountRoutes(app: Hono<AppEnv>, deps: AppDeps): void {
  app.route('/', systemRoutes(deps));
  app.route('/', meRoutes(deps));
  app.route('/', appCredentialRoutes(deps));
  app.route('/', channelRoutes(deps));
  app.route('/', connectRoutes(deps));
  app.route('/', mediaRoutes(deps));
  app.route('/', pieceRoutes(deps));
  app.route('/', deliveryRoutes(deps));
  app.route('/', notificationRoutes(deps));
  app.route('/', campaignRoutes(deps));
  app.route('/', campaignDetailRoutes(deps));
  app.route('/', clipSubmissionRoutes(deps));
  app.route('/', userRoutes(deps));
  app.route('/', passwordResetRoutes(deps));
  app.route('/', apiKeyRoutes(deps));
  if (deps.config.ENABLE_SANDBOX) app.route('/', sandboxRoutes(deps));
}
