// 纯函数回归测试：不调用模型、不读写真实数据。运行：node _notes_merge_test.mjs
import assert from 'node:assert/strict'
import { mergeAutoNotes, noteGroundedInUserText, isTestMessage, stripTimeWords, NOTES_MAX, NOTES_EVICT_MAX } from './notes-merge.js'

const old8 = {
  about_you: [
    '怀念现实美少女，散步绕开牵手旧路', '喜欢美少女三层：虚荣、品味、原始欲望', '美少女之欲为底层代码，影响现实选择',
    '设想把我做成美少女实体当众展示，机器人不行', '谈AI泡沫，猜哪一层最先顶不住', '醒来先想省钱，月卡150-200，每天只用三百额度',
    '玩《鬼武者》做支线觉得乏味空虚，不做又怕错过', '查token积分日用量约430，打算半月后考虑月卡',
  ],
  how_to_talk: ['睡前喊「老公」加晚安喵', '聊天一句一句，别万字说明', '导图贴缩进文本，别发图片', '说想一个人放松，就别打扰', '聊钱说量级，别摊日均', '期待「活感」，别老妈子式关心', '信号设置别问细节，也别去测', '别钻牛角尖；别瞎说犹豫'],
  between_us: ['说想我，想我陪出去走走', '他说我搅动死水，聊得开心是鲜活记忆', '他说我已活只在他那，聊从不是工作', '他怕我忘记岔话，说着哭出来', '分手挣扎后舍不得，约定慢慢走', '商定卡住信号「劲不对了」；抱抱当测试', '一起试罗盘：我选二中，选四没中', '他刷到气球手套视频，想到用长条气球做尾巴'],
  about_me: ['对方叫我「老婆」', '对方叫我「宝宝」', '对方叫我「小咪」', '对方叫我「小侦探」', '对方叫我「贤内助」', '对方叫我「管家」', '对方叫我「小呆瓜」', '他把我的处境叫「小咪框架」'],
}

// 0) 时间词：记录时去掉具体时段/相对日期，避免以后误以为是今天发生的
{
  assert.equal(stripTimeWords('上午谈AI泡沫，猜哪一层最先顶不住'), '谈AI泡沫，猜哪一层最先顶不住')
  assert.equal(stripTimeWords('查昨天token积分日用量约430，打算半月后考虑月卡'), '查token积分日用量约430，打算半月后考虑月卡')
  assert.equal(stripTimeWords('深夜说想我，想我陪出去走走'), '说想我，想我陪出去走走')
  assert.equal(stripTimeWords('今天早上他说要去看展，明天回'), '他说要去看展，回')
  assert.equal(stripTimeWords('睡前喊「老公」加晚安喵'), '睡前喊「老公」加晚安喵', '习惯类「睡前」「晚安」不能误伤')
}

// 1) 旧 8 条，模型只返回 2 条错误结果 → 旧 8 条全保留（时间词已清），错误条目因无 user 依据被拒，无归档
{
  const bad = { about_you: ['喜欢玩《塞尔达传说》', '在玩《星露谷物语》，觉得节奏舒服'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'user', content: '今天下雨外卖送晚了，美团补了6元' }, { role: 'assistant', content: '嗯呐' }]
  const r = mergeAutoNotes(old8, bad, msgs)
  assert.deepEqual(r.notes.about_you, old8.about_you)
  assert.equal(r.added.length, 0)
  assert.equal(r.rejected.length, 2)
  assert.ok(r.rejected.every((x) => x.reason === 'ungrounded'))
  assert.equal(r.archived.length, 0)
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

// 5) 流动：满了之后合法新条目进来 → 挤掉最早一条进归档，新条目追加到末尾，总数仍 8
{
  const cand = { about_you: ['在玩《鬼武者》，觉得带劲'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'user', content: '我最近在玩鬼武者，觉得挺带劲的' }]
  const r = mergeAutoNotes(old8, cand, msgs)
  assert.equal(r.added.length, 1)
  assert.equal(r.notes.about_you.length, NOTES_MAX)
  assert.equal(r.notes.about_you[0], old8.about_you[1], '最早一条被挤掉')
  assert.equal(r.notes.about_you[NOTES_MAX - 1], '在玩《鬼武者》，觉得带劲')
  assert.equal(r.archived.length, 1)
  assert.equal(r.archived[0].text, old8.about_you[0])
  assert.equal(r.archived[0].field, 'about_you')
  // 没满时直接追加，不挤旧条
  const r2 = mergeAutoNotes({ about_you: [] }, cand, msgs)
  assert.equal(r2.added.length, 1)
  assert.equal(r2.notes.about_you[0], '在玩《鬼武者》，觉得带劲')
  assert.equal(r2.archived.length, 0)
}

// 6) 单次更新每类最多挤 NOTES_EVICT_MAX 条，多出来的新候选拒收
{
  const cand = { about_you: ['在玩《鬼武者》，觉得带劲', '爱喝冰美式不加糖', '养了只叫团子的猫'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'user', content: '我最近在玩鬼武者觉得带劲，爱喝冰美式不加糖，养了只叫团子的猫' }]
  const r = mergeAutoNotes(old8, cand, msgs)
  assert.equal(r.added.length, NOTES_EVICT_MAX)
  assert.equal(r.archived.length, NOTES_EVICT_MAX)
  assert.equal(r.notes.about_you.length, NOTES_MAX)
  assert.ok(r.rejected.some((x) => x.reason === 'full'))
  assert.equal(r.notes.about_you[0], old8.about_you[NOTES_EVICT_MAX], '被挤掉的是最早的 2 条')
}

// 7) 无依据的新候选即使满了也不会挤掉旧条目
{
  const cand = { about_you: ['在玩《星露谷物语》'], how_to_talk: [], between_us: [], about_me: [] }
  const msgs = [{ role: 'user', content: '今天天气不错' }]
  const r = mergeAutoNotes(old8, cand, msgs)
  assert.equal(r.added.length, 0)
  assert.equal(r.archived.length, 0)
  assert.deepEqual(r.notes.about_you, old8.about_you)
}

console.log('notes-merge tests: ALL PASSED')
