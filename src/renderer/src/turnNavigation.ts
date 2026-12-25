/** @fileoverview 问答轮次自动跟随与未读计数状态管理。 */

/** 维护主视图是否跟随最新题目，并记录暂停跟随期间已浏览过的轮次 ID。 */
export class TurnNavigation {
  following = true;
  private seen = new Set<string>();

  /** 恢复自动跟随并清空历史已读快照。 */
  reset() { this.following = true; this.seen.clear(); }
  /**
   * 暂停自动跟随：首次进入历史停留态（或未指定单题 ID）时将传入轮次全部记为已读；
   * 若已处于停留态且传入了点选轮次 ID，则仅标记该轮次已读，保留后台新增题目的未读计数。
   */
  pause(turns: {id: string}[], selectedId?: string) {
    if (this.following || selectedId === undefined) {
      this.following = false;
      for (const turn of turns) this.seen.add(turn.id);
      if (selectedId !== undefined) this.seen.add(selectedId);
      return;
    }
    this.seen.add(selectedId);
  }
  /** 计算暂停跟随期间新增的未读轮次数量。 */
  unread(turns: {id: string}[]) {
    return this.following ? 0 : turns.filter(turn => !this.seen.has(turn.id)).length;
  }
  /** 判断新到达的轮次是否应自动替换当前展示内容，防止旧轮次或乱序事件抢占视图。 */
  shouldDisplay(current: {id: string; createdAt: number} | null, incoming: {id: string; createdAt: number}) {
    return this.following && (!current || incoming.id === current.id || incoming.createdAt >= current.createdAt);
  }
}
