/**
 * Delivery actions (POST /api/deliveries/:id/actions). Reschedules are optimistic with rollback
 * (ui.md §4): every cached deliveries list moves the item at once, and is restored on failure.
 */
import type { DeliveryActionBody, DeliveryDetailResponse, DeliverySummary, ListDeliveriesResponse } from '@cloudclipp/shared';
import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { useToast } from '../components/ui';
import { api } from './api';
import { ACTION_LABEL } from './states';
import { qk } from './queries';

interface Snapshot {
  lists: [QueryKey, ListDeliveriesResponse | undefined][];
  detail: DeliveryDetailResponse | undefined;
}

function patchSummary(d: DeliverySummary, at: string): DeliverySummary {
  return { ...d, dueAt: at, occurrenceAt: at };
}

export function useDeliveryAction(opts: { onDone?: (d: DeliverySummary) => void } = {}) {
  const qc = useQueryClient();
  const toast = useToast();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: DeliveryActionBody }) => api.deliveryAction({ params: { id }, body }),
    onMutate: async ({ id, body }): Promise<Snapshot | undefined> => {
      if (body.action !== 'reschedule') return undefined;
      await qc.cancelQueries({ queryKey: qk.deliveriesRoot });
      await qc.cancelQueries({ queryKey: qk.delivery(id) });
      const lists = qc.getQueriesData<ListDeliveriesResponse>({ queryKey: qk.deliveriesRoot });
      const detail = qc.getQueryData<DeliveryDetailResponse>(qk.delivery(id));
      for (const [key, data] of lists) {
        if (!data) continue;
        qc.setQueryData<ListDeliveriesResponse>(key, { ...data, items: data.items.map((d) => (d.id === id ? patchSummary(d, body.at) : d)) });
      }
      if (detail) qc.setQueryData<DeliveryDetailResponse>(qk.delivery(id), { ...detail, delivery: patchSummary(detail.delivery, body.at) });
      return { lists, detail };
    },
    onError: (err, { id, body }, snapshot) => {
      if (snapshot) {
        for (const [key, data] of snapshot.lists) qc.setQueryData(key, data);
        if (snapshot.detail) qc.setQueryData(qk.delivery(id), snapshot.detail);
      }
      toast.problem(err, `${ACTION_LABEL[body.action]} failed`);
    },
    onSuccess: (res, { id, body }) => {
      const detail = qc.getQueryData<DeliveryDetailResponse>(qk.delivery(id));
      if (detail) qc.setQueryData<DeliveryDetailResponse>(qk.delivery(id), { ...detail, delivery: res.delivery });
      // Cancel / Unschedule of a post the platform holds: only requested; the engine takes it back
      // from the platform in the background (engine.md §13.3) and a notification says how it went.
      const takingBack = (body.action === 'cancel' || body.action === 'unschedule') && res.delivery.state === 'ready' && res.delivery.platformScheduled;
      toast.success(takingBack ? 'Taking it back from the platform. A notification will say when it is done.' : `${ACTION_LABEL[body.action]}: done`);
      opts.onDone?.(res.delivery);
    },
    onSettled: (_res, _err, { id }) => {
      void qc.invalidateQueries({ queryKey: qk.deliveriesRoot });
      void qc.invalidateQueries({ queryKey: qk.delivery(id) });
    },
  });
}
