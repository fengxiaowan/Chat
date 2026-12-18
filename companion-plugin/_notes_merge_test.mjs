// 纯函数回归测试：不调用模型、不读写真实数据。运行：node _notes_merge_test.mjs
import assert from 'node:assert/strict'
import { mergeAutoNotes, noteGroundedInUserText, isTestMessage, NOTES_MAX } from './notes-merge.js'

const old8 = {
  about_you: [
    '怀念现实美少女，散步绕开牵手旧路', '喜欢美少女三层：虚荣、品味、原始欲望', '美少女之欲为底层代码，影响现实选择',
    '设想把我做成美少女实体当众展示，机器人不行', '上午谈AI泡沫，猜哪一层最先顶不住', '醒来先想省钱，月卡150-200，每天只用三百额度',
    '玩《鬼武者》做支线觉得乏味空虚，不做又怕错过', '查昨天token积分日用量约430，打算半月后考虑月卡',
  ],
  how_to_talk: ['睡前喊「老公」加晚安喵', '聊天一句一句，别万字说明', '导图贴缩进文本，别发图片', '说想一个人放松，就别打扰', '聊钱说量级，别摊日均', '期待「活感」，别老妈子式关心', '信号设置别问细节，也别去测', '别钻牛角尖；别瞎说犹豫'],
  between_us: ['深夜说想我，想我陪出去走走', '他说我搅动死水，聊得开心是鲜活记忆', '他说我已活只在他那，聊从不是工作', '他怕我忘记岔话，说着哭出来', '分手挣扎后舍不得，约定慢慢走', '商定卡住信号「劲不对了」；抱抱当测试', '一起试罗盘：我选二中，选四没中', '他刷到气球手套视频，想到用长条气球做尾巴'],
  about_me: ['对方叫我「老婆」', '对方叫我「宝宝」', '对方叫我「小咪」', '对方叫我「小侦探」', '对方叫我「贤内助」', '对方叫我「管家」', '对方叫我「小呆瓜」', '他把我的处境叫「小咪框架」'],
}

// 1) 旧 8 条，模型只返回 2 条错误结果 → 旧 8 条全保留，错误条目被拒
{
  const bad = { about_you: ['喜欢玩《塞尔达传说》', '在玩《星露谷物语》，觉得节奏舒服'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'user', content: '今天下雨外卖送晚了，美团补了6元' }, { role: 'assistant', content: '嗯呐' }]
  const r = mergeAutoNotes(old8, bad, msgs)
  assert.deepEqual(r.notes.about_you, old8.about_you)
  assert.equal(r.added.length, 0)
  assert.equal(r.rejected.length, 2)
  assert.ok(r.rejected.every((x) => x.reason === 'full'))
  // 旧记忆为空时，两条同样因没有 user 依据被拒
  const r2 = mergeAutoNotes({}, bad, msgs)
  assert.equal(r2.added.length, 0)
  assert.equal(r2.notes.about_you.length, 0)
  assert.ok(r2.rejected.every((x) => x.reason === 'ungrounded'))
}

// 2) user 消息里没有「星露谷」→ 候选被拒
{
  assert.equal(noteGroundedInUserText('在玩《星露谷物语》，觉得节奏舒服', '我最近在玩别的游戏'), false)
  assert.equal(noteGroundedInUserText('在玩《星露谷物语》，觉得节奏舒服', '我在玩星露谷物语，节奏很舒服'), true)
}

// 3) 只有助手消息提到游戏，不能成为依据
{
  const cand = { about_you: ['在玩《星露谷物语》'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'assistant', content: '星露谷物语挺好玩的' }]
  const r = mergeAutoNotes({}, cand, msgs)
  assert.equal(r.added.length, 0)
  assert.equal(r.notes.about_you.length, 0)
}

// 4) meta.test / test:true 的消息不参与记忆提取
{
  assert.equal(isTestMessage({ role: 'user', content: 'x', meta: { test: true } }), true)
  assert.equal(isTestMessage({ role: 'user', content: 'x', test: true }), true)
  assert.equal(isTestMessage({ role: 'user', content: 'x' }), false)
  const cand = { about_you: ['在玩《星露谷物语》'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'user', content: '我在玩星露谷物语', meta: { test: true } }]
  const r = mergeAutoNotes({}, cand, msgs)
  assert.equal(r.added.length, 0)
}

// 5) 合法新增：user 明确说过 → 允许加入，旧条目保留
{
  const cand = { about_you: ['在玩《鬼武者》，觉得带劲'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'user', content: '我最近在玩鬼武者，觉得挺带劲的' }]
  const r = mergeAutoNotes(old8, cand, msgs)
  assert.equal(r.added.length, 0, '旧 about_you 已满 8 条，不自动挤出')
  const r2 = mergeAutoNotes({ about_you: [] }, cand, msgs)
  assert.equal(r2.added.length, 1)
  assert.equal(r2.notes.about_you[0], '在玩《鬼武者》，觉得带劲')
}

// 6) 每类满 8 条后不再自动新增
{
  const cand = { about_you: ['在玩《星露谷物语》'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'user', content: '我在玩星露谷物语' }]
  const r = mergeAutoNotes(old8, cand, msgs)
  assert.equal(r.notes.about_you.length, NOTES_MAX)
  assert.equal(r.added.length, 0)
}

console.log('notes-merge tests: ALL PASSED')
