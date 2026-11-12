/** URL search params of the routes (validated in router.tsx). */

export interface CalendarSearch {
  view?: 'week' | 'month';
  /** yyyy-MM-dd in the workspace time zone. */
  date?: string;
  channelId?: string;
  /** Comma-separated delivery states. */
  state?: string;
}

export interface DeliveriesSearch {
  state?: string;
  channelId?: string;
}

export interface ChannelsSearch {
  connected?: string;
  /** One of our own error codes (connect.ts); free-form text from the URL is never shown. */
  error?: string;
}
