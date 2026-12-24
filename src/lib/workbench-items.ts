export const kinds = ['PROJECT', 'AI'] as const;
export const states = ['TODO', 'ACTIVE', 'BLOCKED', 'DONE'] as const;
export type Kind = typeof kinds[number];
export type State = typeof states[number];
export const labels = { TODO: '待开始', ACTIVE: '进行中', BLOCKED: '受阻', DONE: '已完成' };
export type Item = {
  id: string; title: string; note: string; status: State; updatedAt: string; version: number;
};
export type ItemPage = {
  rows: Item[];
  counts: Record<State, number>;
  canEdit: boolean;
  global: boolean;
  hasMore: boolean;
};
