import { create } from 'zustand';
import type { LocalActivityState } from '@shared/profile';

interface ActivityStore {
  activity: LocalActivityState;
  setActivity(next: LocalActivityState): void;
  refresh(): Promise<void>;
}

const EMPTY: LocalActivityState = { primary: null, music: null };

export const useLocalActivity = create<ActivityStore>((set) => ({
  activity: EMPTY,
  setActivity: (activity) => set({ activity }),
  refresh: async () => {
    try {
      const next = await window.only.getLocalActivity();
      set({ activity: next ?? EMPTY });
    } catch {
      // ignora quando o detector não estiver disponível
    }
  },
}));
