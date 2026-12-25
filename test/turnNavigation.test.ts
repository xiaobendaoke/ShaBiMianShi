/** @fileoverview 验证 TurnNavigation 的最新跟随、回看暂停、未读去重、恢复跟随与排队轮次显示顺序。 */
import assert from 'node:assert/strict';
import { TurnNavigation } from '../src/renderer/src/turnNavigation';
const navigation = new TurnNavigation();
const old = {id:'old', createdAt:1}, latest = {id:'latest', createdAt:2};
const next = {id:'next', createdAt:3}, queued = {id:'queued', createdAt:4};
assert.equal(navigation.shouldDisplay(old, latest), true);
navigation.pause([old, latest]);
assert.equal(navigation.shouldDisplay(old, next), false);
assert.equal(navigation.shouldDisplay(old, queued), false);
assert.equal(navigation.unread([old, latest, next, queued]), 2);
// 排队中的轮次开始执行时，不得重复计入未读数量。
assert.equal(navigation.unread([old, latest, {...next}, {...queued}]), 2);
navigation.pause([old, latest, next, queued]);
assert.equal(navigation.unread([old, latest, next, queued]), 0);
navigation.reset();
assert.equal(navigation.unread([old, latest, next, queued]), 0);
assert.equal(navigation.shouldDisplay(old, queued), true);
// 显式提交并处于排队态的较新问题，不得被更早开始执行的轮次覆盖。
assert.equal(navigation.shouldDisplay(queued, next), false);
assert.equal(navigation.shouldDisplay(queued, queued), true);
assert.equal(navigation.shouldDisplay(null, old), true);
console.log('PASS follow latest, history pause, unread deduplication, resume and queued ordering');
