import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { fault, setup } from './support.js'
import { Outbox } from '../station/outbox.js'

const ref = { copyId: 'copy-river-two', transferId: 'loan-bilateral' }

async function openLoan(live) {
  await live.station('river-lib').send('dispatch', {
    ...ref, expectedRevision: 0, borrower: 'lake-lib',
  }, 'bilateral-dispatch')
  await live.station('lake-lib').send('receive', { ...ref, expectedRevision: 1 }, 'bilateral-receive')
}

test('双边线路只有相互确认的接管才转移责任，单边报告保持等待并可继续办理', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('lake-lib')
  const hub = live.station('hill-lib')
  await openLoan(live)

  // 提前记录只表达观察，不改变持有人或阶段，也不授予接管资格
  const pre = await hub.send('prerecord', {
    ...ref, expectedRevision: 2, handoverId: 'hand-pre', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'pre-record')
  assert.equal(pre.body.result.receipt.handoverStatus, 'prerecorded')
  assert.equal(pre.body.result.receipt.custodyTransferred, false)
  assert.equal(pre.body.result.handover.awaits, 'fromStation')
  let view = (await owner.send('status', { copyId: ref.copyId })).body.result
  assert.equal(view.currentHolder, 'lake-lib')
  assert.equal(view.phase, 'loaned')
  assert.equal(view.revision, 3)
  assert.equal(view.transfer.bilateral, true)

  // 接管报告先到：责任不移动，状态等待交出方
  const earlyTake = await hub.send('takeover', {
    ...ref, expectedRevision: 3, handoverId: 'hand-one', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'take-early')
  assert.equal(earlyTake.body.result.receipt.handoverStatus, 'awaiting-surrender')
  view = (await hub.send('status', { copyId: ref.copyId })).body.result
  assert.equal(view.currentHolder, 'lake-lib')
  assert.equal(view.handovers.find(item => item.handoverId === 'hand-one').awaits, 'fromStation')
  assert.deepEqual(view.availableActions.includes('takeover'), false)

  // 未相互确认的报告不会自动凑在一起：另一编号的交出仍单独等待
  await borrower.send('surrender', {
    ...ref, expectedRevision: 4, handoverId: 'hand-other', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'surrender-other')
  view = (await owner.send('status', { copyId: ref.copyId })).body.result
  assert.equal(view.currentHolder, 'lake-lib')
  const indexed = Object.fromEntries(view.handovers.map(item => [item.handoverId, item.status]))
  assert.equal(indexed['hand-one'], 'awaiting-surrender')
  assert.equal(indexed['hand-other'], 'awaiting-takeover')

  // 同编号交出补齐后责任才转移
  const matched = await borrower.send('surrender', {
    ...ref, expectedRevision: 5, handoverId: 'hand-one', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'surrender-match')
  assert.equal(matched.body.result.receipt.handoverStatus, 'confirmed')
  assert.equal(matched.body.result.receipt.custodyTransferred, true)
  view = (await owner.send('status', { copyId: ref.copyId })).body.result
  assert.equal(view.currentHolder, 'hill-lib')
  assert.equal(view.phase, 'returning')
  assert.equal(view.handovers.find(item => item.handoverId === 'hand-other').status, 'obsolete')
  assert.equal(live.instance.check().sequence, 6)
})

test('后到报告不能使已确定的责任回到原位，重复侧报告与改线报告被拒绝', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('lake-lib')
  const hub = live.station('hill-lib')
  await openLoan(live)

  await borrower.send('surrender', {
    ...ref, expectedRevision: 2, handoverId: 'hand-one', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'surrender-one')
  await hub.send('takeover', {
    ...ref, expectedRevision: 3, handoverId: 'hand-one', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'takeover-one')
  let view = (await owner.send('status', { copyId: ref.copyId })).body.result
  assert.equal(view.currentHolder, 'hill-lib')

  // 交出方已不再持有，迟到的交出不能移动责任
  await assert.rejects(borrower.send('surrender', {
    ...ref, expectedRevision: 4, handoverId: 'hand-late', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'surrender-late'), fault(409, 'HANDOVER_FROM_NOT_HOLDER'))
  view = (await owner.send('status', { copyId: ref.copyId })).body.result
  assert.equal(view.currentHolder, 'hill-lib')

  // 同一侧不能重复登记，同编号不能改挂到其他两站
  await assert.rejects(hub.send('takeover', {
    ...ref, expectedRevision: 4, handoverId: 'hand-one', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'takeover-dup'), fault(409, 'HANDOVER_SIDE_CLOSED'))
  await assert.rejects(hub.send('takeover', {
    ...ref, expectedRevision: 4, handoverId: 'hand-one', fromStation: 'river-lib', toStation: 'hill-lib',
  }, 'takeover-reroute'), fault(409, 'HANDOVER_ID_CONFLICT'))
})

test('中转可退回出发馆，原馆按最后一次证实的接管入库，争议报告可查清', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('lake-lib')
  const hub = live.station('hill-lib')
  await openLoan(live)

  await borrower.send('surrender', {
    ...ref, expectedRevision: 2, handoverId: 'leg-in', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'leg-in-sur')
  await hub.send('takeover', {
    ...ref, expectedRevision: 3, handoverId: 'leg-in', fromStation: 'lake-lib', toStation: 'hill-lib',
    condition: 'review',
  }, 'leg-in-take')
  // 原馆在自己接管前不能入库
  await assert.rejects(owner.send('shelve', { ...ref, expectedRevision: 4 }),
    fault(409, 'TAKEOVER_UNCONFIRMED'))

  // 中转馆把书退回原馆，原馆接管时登记需要先核查书况，随后隔离入库
  await hub.send('surrender', {
    ...ref, expectedRevision: 4, handoverId: 'leg-home', fromStation: 'hill-lib', toStation: 'river-lib',
  }, 'leg-home-sur')
  await owner.send('takeover', {
    ...ref, expectedRevision: 5, handoverId: 'leg-home', fromStation: 'hill-lib', toStation: 'river-lib',
    condition: 'review',
  }, 'leg-home-take')
  const view = (await hub.send('status', { copyId: ref.copyId })).body.result
  assert.equal(view.currentHolder, 'river-lib')
  const quarantined = await owner.send('shelve', { ...ref, expectedRevision: 6 }, 'final-shelve')
  assert.equal(quarantined.body.result.receipt.phase, 'needs-review')

  // 调书关闭后争议线路仍能从活动与回执查到各报告状态
  const feed = (await hub.send('activity', { after: 0, limit: 20 })).body.result
  assert.deepEqual(feed.events.map(event => event.action),
    ['surrender', 'takeover', 'surrender', 'takeover', 'shelve'])
  assert.equal(feed.events[1].custodyTransferred, true)
  const oldReceipt = await borrower.send('receipt', { messageId: 'leg-in-sur' })
  assert.equal(oldReceipt.body.result.handoverStatus, 'awaiting-takeover')
  assert.equal(oldReceipt.body.result.handover.status, 'confirmed')
})

test('改道或留置使提前记录失效，恢复后需与实际线路吻合的新依据', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('lake-lib')
  const hub = live.station('hill-lib')
  await openLoan(live)

  await hub.send('prerecord', {
    ...ref, expectedRevision: 2, handoverId: 'stale-pre', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'stale')
  // 实际经由另一次交接完成，持有人离开 lake-lib，提前记录变为失效且不授予资格
  await borrower.send('surrender', {
    ...ref, expectedRevision: 3, handoverId: 'real-leg', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'real-sur')
  await hub.send('takeover', {
    ...ref, expectedRevision: 4, handoverId: 'real-leg', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'real-take')
  const view = (await owner.send('status', { copyId: ref.copyId })).body.result
  const stale = view.handovers.find(item => item.handoverId === 'stale-pre')
  assert.equal(stale.status, 'obsolete')
  assert.ok(stale.reason.includes('提前记录'))
  // 失效的提前记录不能直接充当接管：即便沿用编号提交，也只是新的未确认报告
  const reBased = await hub.send('takeover', {
    ...ref, expectedRevision: 5, handoverId: 'stale-pre', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'use-stale')
  assert.equal(reBased.body.result.receipt.handoverStatus, 'obsolete')
  assert.equal(reBased.body.result.receipt.custodyTransferred, false)
  const after = (await owner.send('status', { copyId: ref.copyId })).body.result
  assert.equal(after.currentHolder, 'hill-lib')
})

test('双边承诺下旧版直接归还被拒绝，单方线路仍照常登记', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('lake-lib')
  const hub = live.station('hill-lib')
  await openLoan(live)
  await assert.rejects(hub.send('return', { ...ref, expectedRevision: 2 }),
    fault(409, 'BILATERAL_RETURN_BLOCKED'))
  await assert.rejects(borrower.send('surrender', {
    ...ref, expectedRevision: 2, handoverId: 'wrong-route', fromStation: 'garden-lib', toStation: 'hill-lib',
  }, 'bad-route'), fault(409, 'HANDOVER_ROUTE'))

  // 未启用双边核对的线路保持原有单方归还；有访问权的馆站发起交接动作也会被拒绝
  const legacy = { copyId: 'copy-river', transferId: 'loan-legacy' }
  await owner.send('dispatch', { ...legacy, expectedRevision: 0, borrower: 'garden-lib' }, 'legacy-dispatch')
  const garden = live.station('garden-lib')
  await garden.send('receive', { ...legacy, expectedRevision: 1 }, 'legacy-receive')
  await assert.rejects(hub.send('surrender', {
    ...legacy, expectedRevision: 2, handoverId: 'legacy-hand', fromStation: 'garden-lib', toStation: 'hill-lib',
  }, 'legacy-hand'), fault(409, 'HANDOVER_NOT_ENABLED'))
  const returned = await hub.send('return', { ...legacy, expectedRevision: 2 }, 'legacy-return')
  assert.equal(returned.body.result.receipt.phase, 'returning')
})

test('馆站用原身份补领交接报告时区分本馆受理与接力站确认结果，待发目录可恢复', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const borrower = live.station('lake-lib')
  const hub = live.station('hill-lib')
  await openLoan(live)
  const queue = new Outbox(join(rig.temporary, 'outbox'), borrower)
  const body = { ...ref, expectedRevision: 2, handoverId: 'recover-hand', fromStation: 'lake-lib', toStation: 'hill-lib' }
  await queue.stage('surrender', body, 'recover-message')
  const delivered = await queue.deliver('recover-message')
  // 本馆受理回执只说明单方报告已登记，责任尚未转移
  assert.equal(delivered.receipt.handoverStatus, 'awaiting-takeover')
  assert.equal(delivered.receipt.custodyTransferred, false)
  // 接管补齐后，发送馆用原通信编号查询，得到接力站确认的真实最新状态
  await hub.send('takeover', { ...ref, expectedRevision: 3, handoverId: 'recover-hand',
    fromStation: 'lake-lib', toStation: 'hill-lib' }, 'recover-take')
  const fresh = await borrower.send('receipt', { messageId: 'recover-message' })
  assert.equal(fresh.body.result.handoverStatus, 'awaiting-takeover')
  assert.equal(fresh.body.result.handover.status, 'confirmed')
  assert.equal(fresh.body.result.handover.currentHolder, 'hill-lib')
  // 本地待发目录的已存凭据仍可恢复，且与原受理回执一致
  const recovered = await new Outbox(join(rig.temporary, 'outbox'), borrower).recover('recover-message')
  assert.deepEqual(recovered.receipt, delivered.receipt)
})

test('交接报告参与方可查询等待对象，重启后台账校验与活动明细保持一致', async t => {
  const rig = await setup(t)
  const live = await rig.start()
  const owner = live.station('river-lib')
  const borrower = live.station('lake-lib')
  const hub = live.station('hill-lib')
  await openLoan(live)
  await hub.send('prerecord', {
    ...ref, expectedRevision: 2, handoverId: 'restart-pre', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'restart-pre')
  await borrower.send('surrender', {
    ...ref, expectedRevision: 3, handoverId: 'restart-hand', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'restart-sur')
  await hub.send('takeover', {
    ...ref, expectedRevision: 4, handoverId: 'restart-hand', fromStation: 'lake-lib', toStation: 'hill-lib',
  }, 'restart-take')
  const before = live.instance.check()
  await live.stop()
  const recovered = await rig.start()
  assert.deepEqual(recovered.instance.check(), before)
  const feed = (await recovered.station('hill-lib').send('activity', { after: 0, limit: 20 })).body.result
  const takeover = feed.events.find(event => event.action === 'takeover')
  assert.equal(takeover.handoverId, 'restart-hand')
  assert.equal(takeover.handoverStatus, 'confirmed')
  assert.equal(takeover.fromStation, 'lake-lib')
  assert.equal(takeover.toStation, 'hill-lib')
  const receipt = await recovered.station('lake-lib').send('receipt', { messageId: 'restart-sur' })
  assert.equal(receipt.body.result.handover.status, 'confirmed')
  assert.equal((await recovered.station('river-lib').send('status', { copyId: ref.copyId })).body.result.currentHolder,
    'hill-lib')
})
