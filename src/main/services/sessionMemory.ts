/**
 * @fileoverview 会话记忆管理模块，负责从文档与用户纠偏中校验并沉淀已确认事实、
 * 生成上下文摘要，并在历史草稿中隐去未经本轮资料核实的指标数字。
 */

import crypto from 'node:crypto';
import type {SessionMemory,MemoryEntry,TurnRecord} from '../types';
import {projectAliases} from './projectFocus';
/** 可供记忆事实引用的原始来源项。 */
export interface MemorySource {id:string;type:'document'|'user';text:string;}

/** 获取指定对话轮次实际关联并参与检索的文档 ID 列表。 */
export function turnContextDocuments(turn: TurnRecord): string[] {
  return turn.retrieval?.contextDocumentIds ?? [...new Set([
    ...(turn.retrieval?.documentIds ?? []), ...turn.citations.map(citation => citation.documentId)
  ])];
}

/** 根据显式切换指令或别名匹配，从已有记忆中推断当前问题对应的单一项目名。 */
export function selectedProject(memory:SessionMemory,question:string) {
  const explicit=question.trim().match(/^(?:切换到|换到|回到)([^，。？！?]{1,60}?项目)/)?.[1];
  // 过滤跨项目合并名称（含 ` / `），避免将多个项目拼成单一当前项目。
  const projects=[...new Set(memory.entries.map(e=>e.project))].filter(p=>p&&p!=='未归类'&&!p.includes(' / '));
  const q=question.normalize('NFKC').toLowerCase().replace(/yolov(?=\d)/g,'yolo').replace(/[\s_\-]/g,'');
  const scores=projects.map(project=>({project,score:projectAliases(project).filter(a=>q.includes(a)).reduce((n,a)=>n+(/\d/.test(a)?8:3),0)})).filter(p=>p.score>0).sort((a,b)=>b.score-a.score);
  const cleanCurrent=(memory.currentProject?.includes(' / ')?'':memory.currentProject)||'';
  return explicit||projects.find(p=>question.includes(p))||scores[0]?.project||cleanCurrent;
}
/** 校验模型提取的记忆补丁，仅允许逐字命中来源的引文与用户直接纠偏成为已确认事实。 */
export function verifiedMemoryPatch(current:SessionMemory,result:any,sources:MemorySource[],question:string,documentIds?:string[]):SessionMemory {
  if(!result||typeof result!=='object')return current;
  const entries=[...current.entries];
  for(const fact of Array.isArray(result.facts)?result.facts:[]) {
    if(!fact||typeof fact!=='object')continue;
    const source=sources.find(s=>s.id===fact.sourceId),quote=typeof fact.quote==='string'?fact.quote.trim():'';
    // 记忆确认红线：引文长度需在合理区间且必须原样出现在来源文本中，防止模型改写混入推测。
    if(!source||quote.length<5||quote.length>1200||!source.text.includes(quote))continue;
    const project=String(fact.project||result.project||current.currentProject||'未归类').slice(0,120);
    const id=crypto.createHash('sha256').update(project+source.id+quote).digest('hex').slice(0,24);
    if(!entries.some(e=>e.id===id)) entries.push({id,project,topic:String(fact.topic||'').slice(0,120),kind:'fact',text:quote,source:{type:source.type,id:source.id,quote},confirmed:true,updatedAt:Date.now()});
  }
  for(const [field,kind] of [['working','working'],['uncertain','uncertain']] as const) {
    for(const value of Array.isArray(result[field])?result[field].slice(0,5):[]) {
      if(typeof value!=='string'||!value.trim())continue;
      entries.push({id:crypto.randomUUID(),project:String(result.project||current.currentProject||'未归类').slice(0,120),kind,text:value.slice(0,500),source:{type:'assistant',id:'generated-summary',documentIds},confirmed:false,updatedAt:Date.now()});
    }
  }
  // 记忆确认红线：仅用户直接纠偏可覆盖先前的用户事实，绝不信任模型生成的草稿；按文本去重避免重复写入。
  const correction=sources.find(s=>s.id==='user-correction');
  if(correction) {
    const normalizedCorrection = correction.text.trim().slice(0, 1500);
    const alreadyExists = entries.some(
      e => e.confirmed && e.source.type === 'user' && e.text.trim() === normalizedCorrection
    );
    if (!alreadyExists && normalizedCorrection) {
      entries.push({id:crypto.randomUUID(),project:current.currentProject||String(result.project||'未归类'),kind:'fact',text:normalizedCorrection,source:{type:'user',id:'user-correction',quote:correction.text},confirmed:true,updatedAt:Date.now()});
    }
  }
  return {...current,currentProject:current.currentProject||String(result.project||'').slice(0,120),entries:[...entries.filter(e=>e.kind==='fact').slice(-100),...entries.filter(e=>e.kind!=='fact').slice(-30)]};
}
/** 按项目相关性分层组装用户纠偏、来源事实与未确认进展，供提示词注入。 */
export function memoryContext(memory:SessionMemory,question:string,documentIds?:string[],activeFocusName?:string) {
  const cleanCurrent=(memory.currentProject?.includes(' / ')?'':memory.currentProject)||'';
  const project=activeFocusName!==undefined?(activeFocusName.includes(' / ')?'':activeFocusName):(documentIds?.length?cleanCurrent:selectedProject({...memory,currentProject:cleanCurrent},question));
  const keys=projectAliases(project);
  const hasExplicitScope = Boolean(project) || Boolean(documentIds?.length);
  const relevant=memory.entries.filter(e=>{
    if(e.source.type==='document'&&documentIds?.length)return documentIds.some(id=>e.source.id.startsWith(id+'_c'));
    // 无聚焦项目且无目标文档时，不再倾倒全部项目的文档事实与工作笔记，防止污染纯八股或零证据防幻觉守卫。
    if(!hasExplicitScope) return e.confirmed && e.source.type==='user' && e.project==='未归类';
    return e.project===project||e.project==='未归类'||(keys.length>0&&keys.every(k=>projectAliases(e.project).includes(k)));
  });
  const corrected=relevant.filter(e=>e.confirmed&&e.source.type==='user').sort((a,b)=>b.updatedAt-a.updatedAt).map(e=>({project:e.project,text:e.text}));
  const docFacts=relevant.filter(e=>e.kind==='fact'&&e.source.type==='document').slice(-24).map(e=>({project:e.project,topic:e.topic||undefined,text:e.text}));
  const workingNotes=relevant.filter(e=>e.kind!=='fact').slice(-12).map(e=>({project:e.project,kind:e.kind,text:e.text}));
  return `当前项目：${project||'按本题及资料判断，禁止混用不同项目或故障'}\n用户确认/纠正（优先于旧文档）：${JSON.stringify(corrected).slice(0,5000)}\n项目来源事实：${JSON.stringify(docFacts).slice(0,5000)}\n会话进展与未确认推测（不是个人事实证据）：${JSON.stringify(workingNotes).slice(0,2500)}`;
}
// 百分号要求紧贴数字，避免把代码取模运算（如 `n % 2`、`10 % 3`）误伤为百分比指标。
const DRAFT_METRIC_PATTERN = /(?:\*\*)?\d+(?:\.\d+)?(?:\*\*)?(?:%|\s*(?:(?:ms|us|ns|s|fps|kb|mb|gb|tb|tops|khz|mhz|ghz|mw|w)\b|毫秒|微秒|秒|帧|倍|个百分点))/gi;

/** 隐去历史草稿中未出现在对应轮次引用语料里的数值指标，防止幻觉数字跨轮传播（跳过代码块与纯通用八股）。 */
export function scrubUnverifiedDraftMetrics(answer: string, turn: TurnRecord, extraVerifiedCorpus = ''): string {
  if (turn.retrieval?.intent === 'general_tech' && !(turn.citations || []).length) {
    return answer;
  }
  const verifiedCorpus = [
    ...(turn.citations || []).map(c => `${c.fullText || ''} ${c.snippet || ''}`),
    extraVerifiedCorpus
  ]
    .join(' ')
    .normalize('NFKC')
    .toLowerCase();
  // 跳过围栏代码块内部，防止算法代码中的常量或取模运算被破坏。
  const parts = answer.split(/(```[\s\S]*?```)/g);
  return parts
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      return segment.replace(DRAFT_METRIC_PATTERN, match => {
        const num = match.match(/\d+(?:\.\d+)?/)?.[0];
        if (num) {
          const escaped = num.replace('.', '\\.');
          if (new RegExp(`(?<!\\d)${escaped}(?!\\d)`).test(verifiedCorpus)) return match;
        }
        return '[未核实指标已隐去]';
      });
    })
    .join('');
}

/** 构造最近 4 轮对话上下文，并隔离旧策略版本回答与未核实草稿指标。 */
export function recentContext(turns:TurnRecord[],includeDrafts=true) {
  return turns.slice(-4).map(t=>({
    question:t.question.slice(0,2500),
    draft:includeDrafts&&t.answerPolicyVersion===2?scrubUnverifiedDraftMetrics(t.answer.slice(0,1600),t):undefined,
    warning:t.answerPolicyVersion===2?'历史草稿仅用于理解对话衔接，任何具体指标严格以本轮参考资料为准':'旧版回答已隔离，不继承其格式或未经确认的细节'
  }));
}
/** 判断用户输入是否为显式的事实更正或补充声明。 */
export function isUserCorrection(text:string) {return /^(更正|纠正|修正|补充事实|实际上|我用的是|我负责的是)/.test(text.trim());}
