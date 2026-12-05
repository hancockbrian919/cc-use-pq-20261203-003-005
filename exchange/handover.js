import { Fault } from '../federation/contract.js'

function conflict(code, message, details) {
  throw new Fault(409, code, message, details)
}

function unavailable() {
  return new Fault(404, 'COPY_UNAVAILABLE', '馆站无法访问该复本')
}

export function eligibleParties(copy) {
  const transfer = copy.transfer
  return [...new Set([copy.owner, transfer.borrower, ...transfer.allowedHubs])].sort()
}

function requireBilateral(copy) {
  if (!copy.transfer.bilateral) {
    conflict('HANDOVER_NOT_ENABLED', '该调书线路未启用双边核对，仍使用单方归还登记')
  }
}

function activeTransfer(copy) {
  if (!copy.transfer || copy.phase === 'available' || copy.phase === 'needs-review'
      || copy.phase === 'withdrawn') {
    conflict('PHASE_CONFLICT', '复本所在阶段不接受交接报告', { phase: copy.phase })
  }
  return copy.transfer
}

function findHandover(transfer, id) {
  return transfer.handovers.find(item => item.id === id) ?? null
}

function assertRoute(copy, body) {
  const parties = new Set(eligibleParties(copy))
  if (!parties.has(body.fromStation) || !parties.has(body.toStation)
      || body.fromStation === body.toStation) {
    conflict('HANDOVER_ROUTE', '交接双方须为该调书线路上两个不同的登记馆站',
      { eligibleParties: [...parties].sort() })
  }
}

function assertSameRoute(handover, body) {
  if (handover.from !== body.fromStation || handover.to !== body.toStation) {
    conflict('HANDOVER_ID_CONFLICT', '交接编号已用于其他两站之间的交接', {
      handoverId: handover.id, from: handover.from, to: handover.to,
    })
  }
}

function newHandover(body, now) {
  return {
    id: body.handoverId,
    from: body.fromStation,
    to: body.toStation,
    surrenderAt: null,
    takeoverAt: null,
    prerecordAt: null,
    confirmedAt: null,
    condition: null,
  }
}

function withHandover(copy, transfer, handover) {
  const handovers = transfer.handovers.map(item => (item.id === handover.id ? handover : item))
  return {
    ...copy,
    revision: copy.revision + 1,
    transfer: { ...transfer, handovers },
  }
}

function confirmHandover(copy, transfer, handover, now, condition) {
  const confirmed = {
    ...handover,
    confirmedAt: now,
    condition: condition ?? handover.condition ?? 'intact',
  }
  const handovers = transfer.handovers.map(item => (item.id === confirmed.id ? confirmed : item))
  return {
    ...copy,
    revision: copy.revision + 1,
    phase: 'returning',
    currentHolder: confirmed.to,
    transfer: {
      ...transfer,
      handovers,
      returnedAt: now,
      returnHub: confirmed.to,
      condition: confirmed.condition,
    },
  }
}

export function surrender(copy, actor, body, now) {
  const transfer = activeTransfer(copy)
  requireBilateral(copy)
  assertRoute(copy, body)
  if (actor.id !== body.fromStation) {
    throw unavailable()
  }
  if (copy.currentHolder !== body.fromStation) {
    conflict('HANDOVER_FROM_NOT_HOLDER', '交出方当前并不持有复本，不能登记交出',
      { currentHolder: copy.currentHolder })
  }
  const existing = findHandover(transfer, body.handoverId)
  if (existing) {
    assertSameRoute(existing, body)
    if (existing.surrenderAt !== null) {
      conflict('HANDOVER_SIDE_CLOSED', '本馆交出报告已受理，不能重复登记')
    }
    const handover = { ...existing, surrenderAt: now }
    if (handover.takeoverAt !== null) {
      return confirmHandover(copy, transfer, handover, now)
    }
    return withHandover(copy, transfer, handover)
  }
  const handover = { ...newHandover(body, now), surrenderAt: now }
  return {
    ...copy,
    revision: copy.revision + 1,
    transfer: { ...transfer, handovers: [...transfer.handovers, handover] },
  }
}

export function takeover(copy, actor, body, now) {
  const transfer = activeTransfer(copy)
  requireBilateral(copy)
  assertRoute(copy, body)
  if (actor.id !== body.toStation) {
    throw unavailable()
  }
  const condition = body.condition ?? 'intact'
  const existing = findHandover(transfer, body.handoverId)
  if (existing) {
    assertSameRoute(existing, body)
    if (existing.takeoverAt !== null) {
      conflict('HANDOVER_SIDE_CLOSED', '本馆接管报告已受理，不能重复登记')
    }
    const handover = { ...existing, takeoverAt: now, condition }
    if (handover.surrenderAt !== null) {
      if (copy.currentHolder !== handover.from) {
        conflict('HANDOVER_FROM_NOT_HOLDER', '交出方已不再持有复本，报告不能相互确认',
          { currentHolder: copy.currentHolder })
      }
      return confirmHandover(copy, transfer, handover, now, condition)
    }
    return withHandover(copy, transfer, handover)
  }
  const handover = { ...newHandover(body, now), takeoverAt: now, condition }
  return {
    ...copy,
    revision: copy.revision + 1,
    transfer: { ...transfer, handovers: [...transfer.handovers, handover] },
  }
}

export function prerecord(copy, actor, body, now) {
  const transfer = activeTransfer(copy)
  requireBilateral(copy)
  assertRoute(copy, body)
  if (actor.id !== body.toStation) {
    throw unavailable()
  }
  const existing = findHandover(transfer, body.handoverId)
  if (existing) {
    assertSameRoute(existing, body)
    if (existing.prerecordAt !== null) {
      conflict('HANDOVER_SIDE_CLOSED', '该交接的提前记录已存在')
    }
    if (existing.surrenderAt !== null || existing.takeoverAt !== null) {
      conflict('HANDOVER_CLOSED', '交接已进入正式报告阶段，不能再补提前记录')
    }
    return withHandover(copy, transfer, { ...existing, prerecordAt: now })
  }
  const handover = { ...newHandover(body, now), prerecordAt: now }
  return {
    ...copy,
    revision: copy.revision + 1,
    transfer: { ...transfer, handovers: [...transfer.handovers, handover] },
  }
}

export function handoverStatus(copy, handover) {
  if (handover.confirmedAt !== null) {
    return { status: 'confirmed', awaits: null, reason: null }
  }
  if (handover.prerecordAt !== null && handover.surrenderAt === null && handover.takeoverAt === null) {
    if (copy.currentHolder !== handover.from) {
      return {
        status: 'obsolete',
        awaits: null,
        reason: '线路已改道或复本被留置核验，提前记录与实际线路不符，未授予接管资格',
      }
    }
    return { status: 'prerecorded', awaits: 'fromStation', reason: null }
  }
  if (copy.currentHolder !== handover.from) {
    return {
      status: 'obsolete',
      awaits: null,
      reason: '责任已由另一次经双方确认的接管转移，本交接报告无法再接上',
    }
  }
  if (handover.surrenderAt !== null && handover.takeoverAt === null) {
    return { status: 'awaiting-takeover', awaits: 'toStation', reason: null }
  }
  if (handover.takeoverAt !== null && handover.surrenderAt === null) {
    return { status: 'awaiting-surrender', awaits: 'fromStation', reason: null }
  }
  return { status: 'obsolete', awaits: null, reason: '交接报告未相互确认' }
}

export function handoverView(copy, handover) {
  const { status, awaits, reason } = handoverStatus(copy, handover)
  return {
    handoverId: handover.id,
    fromStation: handover.from,
    toStation: handover.to,
    status,
    awaits,
    reason,
    surrenderAt: handover.surrenderAt,
    takeoverAt: handover.takeoverAt,
    prerecordAt: handover.prerecordAt,
    confirmedAt: handover.confirmedAt,
    condition: handover.condition,
  }
}

export function availableActions(copy, actor) {
  const transfer = copy.transfer
  if (!transfer || !transfer.bilateral) {
    return []
  }
  if (!['loaned', 'returning'].includes(copy.phase)) {
    return []
  }
  const actions = []
  const parties = new Set(eligibleParties(copy))
  if (parties.has(actor.id)) {
    actions.push('prerecord')
  }
  if (copy.currentHolder === actor.id) {
    actions.push('surrender')
  }
  for (const handover of transfer.handovers) {
    const state = handoverStatus(copy, handover)
    if (state.status === 'awaiting-takeover' && handover.to === actor.id) {
      actions.push('takeover')
    }
  }
  if (actor.id === copy.owner && copy.currentHolder === copy.owner) {
    actions.push('shelve')
  }
  return [...new Set(actions)]
}

export function handoverReceipt(previous, next, envelope, now) {
  const transfer = next.transfer ?? previous.transfer
  const handover = transfer.handovers.find(item => item.id === envelope.body.handoverId)
  const state = handoverStatus(next, handover)
  return {
    action: envelope.action,
    copyId: next.id,
    transferId: transfer.id,
    handoverId: handover.id,
    fromStation: handover.from,
    toStation: handover.to,
    handoverStatus: state.status,
    custodyTransferred: handover.confirmedAt !== null,
    currentHolder: next.currentHolder,
    revision: next.revision,
    phase: next.phase,
    acceptedAt: now,
  }
}
