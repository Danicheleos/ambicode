import { acceptPlan } from '#modules/evidence/notes';
import { failed } from './common.ts';
import type { Handler } from '#types/harness';

/** `evidence.*` adapters over step 02's writers; they take the ledger the engine already holds. */
export const EVIDENCE_HANDLERS: Readonly<Record<string, Handler>> = {
  'evidence.plan.accept': async (input) => {
    const { ledger, runtime, view, context } = input;
    try {
      await acceptPlan({ runtime, session: view.session, context, ledger }, view.task);
      return { state: 'ok', payload: null };
    } catch (error) {
      return failed(error);
    }
  },
};
