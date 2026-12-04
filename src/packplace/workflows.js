// Определения процессов — данные (принцип 7): ссылки только на
// зарегистрированные действия, условия, эффекты и устройства модуля
// (marketplace.js). Формат проверяет validate.js; переводы подсказок лежат в
// пакете версии (messages), как требует ТЗ 8.5.
//
// Сборка FBS-заказа (ТЗ 6.3): один процесс для одно- и многотоварных заказов.
// скан товара → аренда → [КИЗ] → [следующий товар …] → печать стикера →
// скан наклеенного стикера → завершение. Нет подходящего заказа — стикер не
// печатается. Печать — только после полной комплектации.

const assignLease = {
  orderId: 'result.orderId',
  leaseId: 'result.leaseId',
  stickerCode: 'result.stickerCode',
  labelVersion: 'result.labelVersion',
};

export const fbsPacking = {
  id: 'fbs-packing',
  version: 1,
  context: {
    barcode: 'string?',
    orderId: 'string?',
    leaseId: 'string?',
    stickerCode: 'string?',
    labelVersion: 'number?',
    kizId: 'string?',
  },
  initial: 'await_product',
  // Шаги линии для экрана оператора: какие состояния к какому шагу относятся.
  stages: [
    { id: 'item', title: 'stage.item', states: ['await_product', 'match_order', 'await_item', 'add_item', 'no_order', 'next_task', 'no_task'] },
    { id: 'kiz', title: 'stage.kiz', states: ['await_kiz', 'check_kiz', 'kiz_quarantine', 'kiz_unavailable'], optional: 'marked' },
    { id: 'label', title: 'stage.label', states: ['print_label', 'printer_error'] },
    { id: 'verify', title: 'stage.verify', states: ['verify_label', 'label_waiting', 'finish_order', 'lease_lost'] },
  ],
  // Отмена заказа приходит в любой момент сборки (ТЗ 6.1).
  on: {
    'order.cancelled': [
      { guard: 'order.labelPrinted', target: 'cancelled_after_print', signal: 'supervisor' },
      { target: 'cancelled_before_print', signal: 'supervisor' },
    ],
  },
  states: {
    await_product: {
      prompt: 'pack.scanProduct',
      icon: 'product',
      commands: ['SUSPEND', 'END_SHIFT', 'LOGOUT'],
      on: {
        'barcode.scanned': [
          { guard: 'scan.isProduct', target: 'match_order', assign: { barcode: 'event.payload.code' } },
          { target: 'await_product', signal: 'wrong' },
        ],
      },
    },
    match_order: {
      prompt: 'pack.searching',
      icon: 'search',
      mode: 'offline-safe',
      invoke: {
        action: 'order.matchAndLease',
        input: { barcode: 'ctx.barcode' },
        timeoutMs: 5000,
        onSuccess: [
          { guard: 'order.needsKiz', target: 'await_kiz', assign: assignLease },
          { guard: 'order.isComplete', target: 'print_label', assign: assignLease },
          { target: 'await_item', assign: assignLease },
        ],
        onFailure: 'no_order',
      },
    },
    await_item: {
      prompt: 'pack.scanNextItem',
      icon: 'product',
      commands: ['ABORT', 'SUSPEND'],
      on: {
        'barcode.scanned': [
          { guard: 'order.hasItem', args: { order: 'ctx.orderId' }, target: 'add_item', assign: { barcode: 'event.payload.code' } },
          { target: 'await_item', signal: 'wrong' },
        ],
        'operator.command:ABORT': 'abort_order',
      },
    },
    add_item: {
      prompt: 'pack.checking',
      icon: 'search',
      mode: 'offline-safe',
      invoke: {
        action: 'order.addItem',
        input: { orderId: 'ctx.orderId', leaseId: 'ctx.leaseId', barcode: 'ctx.barcode' },
        timeoutMs: 5000,
        onSuccess: [
          { guard: 'order.needsKiz', target: 'await_kiz' },
          { guard: 'order.isComplete', target: 'print_label' },
          { target: 'await_item' },
        ],
        onFailure: [
          { guard: 'failure.leaseLost', target: 'lease_lost' },
          { target: 'await_item', signal: 'wrong' },
        ],
      },
    },
    await_kiz: {
      prompt: 'pack.scanKiz',
      icon: 'kiz',
      commands: ['ABORT', 'SUSPEND'],
      on: {
        'barcode.scanned': [
          { guard: 'kiz.wellFormed', target: 'check_kiz', assign: { kizId: 'event.payload.kizId' } },
          { target: 'await_kiz', signal: 'wrong' },
        ],
        'operator.command:ABORT': 'abort_order',
      },
    },
    check_kiz: {
      prompt: 'pack.checkingKiz',
      icon: 'kiz',
      mode: 'online-required',
      invoke: {
        action: 'kiz.attach',
        input: { orderId: 'ctx.orderId', leaseId: 'ctx.leaseId', kizId: 'ctx.kizId' },
        timeoutMs: 10000,
        onSuccess: [
          { guard: 'order.isComplete', target: 'print_label' },
          { target: 'await_item' },
        ],
        onFailure: [
          { guard: 'failure.quarantine', target: 'kiz_quarantine' },
          { guard: 'failure.leaseLost', target: 'lease_lost' },
          { guard: 'failure.unavailable', target: 'kiz_unavailable' },
          { target: 'await_kiz', signal: 'wrong' },
        ],
      },
    },
    kiz_quarantine: {
      type: 'error',
      prompt: 'pack.kizQuarantine',
      icon: 'quarantine',
      commands: ['ABORT'],
      on: {
        'barcode.scanned': [
          { guard: 'kiz.wellFormed', target: 'check_kiz', assign: { kizId: 'event.payload.kizId' } },
          { target: 'kiz_quarantine', signal: 'wrong' },
        ],
        'operator.command:ABORT': 'abort_order',
      },
    },
    kiz_unavailable: {
      type: 'error',
      prompt: 'pack.kizUnavailable',
      icon: 'offline',
      commands: ['ABORT'],
      after: { 15000: 'check_kiz' },
      on: {
        'barcode.scanned': [
          { guard: 'kiz.wellFormed', target: 'check_kiz', assign: { kizId: 'event.payload.kizId' } },
          { target: 'kiz_unavailable', signal: 'wrong' },
        ],
        'operator.command:ABORT': 'abort_order',
      },
    },
    print_label: {
      prompt: 'pack.printing',
      icon: 'printer',
      effect: {
        type: 'printer.print',
        device: 'label-printer',
        input: { orderId: 'ctx.orderId', labelVersion: 'ctx.labelVersion' },
        idempotencyKey: 'label:{ctx.orderId}:{ctx.labelVersion}',
        // Скан напечатанной этикетки и подтверждает печать, и завершает
        // сборку; поэтому unknown ведёт туда же, а не в повтор (ТЗ 3.3).
        onCompleted: 'verify_label',
        onUnknown: 'verify_label',
        onFailed: 'printer_error',
      },
    },
    verify_label: {
      prompt: 'pack.stickAndScanLabel',
      icon: 'label',
      commands: ['REPRINT', 'SUSPEND'],
      // Через 2 минуты без скана — напоминание самому упаковщику, а не блокировка:
      // заказ и так не закроется без скана своего стикера, а старшего незачем
      // дёргать из-за большой коробки или отошедшего человека.
      after: { 120000: 'label_waiting' },
      on: {
        'barcode.scanned': [
          { guard: 'label.matches', args: { code: 'ctx.stickerCode' }, target: 'finish_order' },
          { target: 'verify_label', signal: 'wrong' },
        ],
        // Этикетки нет — повтор как новая попытка того же эффекта.
        'operator.command:REPRINT': { target: 'print_label', reattempt: true },
      },
    },
    finish_order: {
      prompt: 'pack.finishing',
      icon: 'search',
      mode: 'offline-safe',
      invoke: {
        action: 'order.complete',
        input: { orderId: 'ctx.orderId', leaseId: 'ctx.leaseId' },
        timeoutMs: 5000,
        onSuccess: 'completed',
        onFailure: 'lease_lost',
      },
    },
    completed: { type: 'final', signal: 'done', prompt: 'pack.done' },

    no_order: {
      type: 'error',
      prompt: 'pack.noOrder',
      icon: 'noOrder',
      commands: ['SUSPEND', 'END_SHIFT', 'LOGOUT'],
      on: {
        'barcode.scanned': [
          { guard: 'scan.isProduct', target: 'match_order', assign: { barcode: 'event.payload.code' } },
          { target: 'no_order', signal: 'wrong' },
        ],
      },
    },
    printer_error: {
      type: 'error',
      prompt: 'pack.printerError',
      icon: 'printer',
      commands: ['REPRINT', 'ABORT'],
      on: {
        'device.connected': [
          { guard: 'device.isPrinter', target: 'print_label' },
          { target: 'printer_error' },
        ],
        'operator.command:REPRINT': 'print_label',
        'operator.command:ABORT': 'abort_order',
      },
    },
    label_waiting: {
      type: 'error',
      prompt: 'pack.labelWaiting',
      icon: 'label',
      commands: ['REPRINT', 'SUSPEND', 'ABORT'],
      on: {
        'barcode.scanned': [
          { guard: 'label.matches', args: { code: 'ctx.stickerCode' }, target: 'finish_order' },
          { target: 'label_waiting', signal: 'wrong' },
        ],
        'operator.command:REPRINT': { target: 'print_label', reattempt: true },
        'operator.command:ABORT': 'abort_order',
      },
    },
    lease_lost: {
      type: 'error',
      requires: 'supervisor',
      prompt: 'pack.leaseLost',
      icon: 'supervisor',
      commands: ['RESOLVE', 'ABORT'],
      on: {
        'operator.command:RESOLVE': 'finish_order',
        'operator.command:ABORT': 'abort_order',
      },
    },
    abort_order: {
      prompt: 'pack.aborting',
      icon: 'search',
      invoke: {
        action: 'order.release',
        input: { orderId: 'ctx.orderId', leaseId: 'ctx.leaseId' },
        timeoutMs: 5000,
        onSuccess: 'aborted',
        onFailure: 'aborted',
      },
    },
    aborted: { type: 'final', signal: 'none', prompt: 'pack.aborted' },
    cancelled_before_print: {
      type: 'error',
      prompt: 'pack.cancelledBeforePrint',
      icon: 'cancelled',
      commands: ['SUSPEND', 'END_SHIFT'],
      on: {
        'barcode.scanned': [
          { guard: 'scan.isProduct', target: 'match_order', assign: { barcode: 'event.payload.code' } },
          { target: 'cancelled_before_print', signal: 'wrong' },
        ],
      },
    },
    cancelled_after_print: {
      type: 'error',
      prompt: 'pack.cancelledAfterPrint',
      icon: 'cancelled',
      commands: [],
      on: {
        'barcode.scanned': [
          { guard: 'label.matches', args: { code: 'ctx.stickerCode' }, target: 'cancel_confirmed' },
          { target: 'cancelled_after_print', signal: 'wrong' },
        ],
      },
    },
    cancel_confirmed: { type: 'final', signal: 'done', prompt: 'pack.cancelConfirmed' },
  },
  messages: {
    en: {
      'pack.scanProduct': 'Scan the item',
      'pack.searching': 'Finding the order…',
      'pack.scanNextItem': 'Scan the next item',
      'pack.checking': 'Checking…',
      'pack.scanKiz': 'Scan the marking code',
      'pack.checkingKiz': 'Checking the code…',
      'pack.kizQuarantine': 'Put this item in quarantine. Scan the code of another unit',
      'pack.kizUnavailable': 'Marking check is unavailable. Retrying…',
      'pack.printing': 'Printing the label…',
      'pack.stickAndScanLabel': 'Stick the label and scan it',
      'pack.finishing': 'Finishing…',
      'pack.done': 'Order packed',
      'pack.noOrder': 'No order for this item. Scan another item',
      'pack.printerError': 'Printer is not responding. Check it and scan REPRINT',
      'pack.labelWaiting': 'The sticker is still not scanned. Scan it, or reprint it if it did not print',
      'pack.leaseLost': 'The order was released. Call the shift supervisor',
      'pack.aborting': 'Cancelling the packing…',
      'pack.aborted': 'Packing cancelled. Return the items to the shelf',
      'pack.cancelledBeforePrint': 'Order cancelled. Return the items to the shelf and scan the next item',
      'pack.cancelledAfterPrint': 'Order cancelled. Peel off the label and scan it',
      'pack.cancelConfirmed': 'Cancelled label removed',
      'stage.item': 'Item', 'stage.kiz': 'Marking code', 'stage.label': 'Label', 'stage.verify': 'Label scan',
    },
    ru: {
      'pack.scanProduct': 'Отсканируйте товар',
      'pack.searching': 'Ищу заказ…',
      'pack.scanNextItem': 'Отсканируйте следующий товар',
      'pack.checking': 'Проверяю…',
      'pack.scanKiz': 'Отсканируйте код маркировки',
      'pack.checkingKiz': 'Проверяю код…',
      'pack.kizQuarantine': 'Отложите товар в карантин. Отсканируйте код другого экземпляра',
      'pack.kizUnavailable': 'Проверка кодов недоступна. Повторяю…',
      'pack.printing': 'Печатаю стикер…',
      'pack.stickAndScanLabel': 'Наклейте стикер и отсканируйте его',
      'pack.finishing': 'Завершаю…',
      'pack.done': 'Заказ собран',
      'pack.noOrder': 'Для этого товара нет заказа. Отсканируйте другой товар',
      'pack.printerError': 'Принтер не отвечает. Проверьте его и отсканируйте «Повтор печати»',
      'pack.labelWaiting': 'Стикер ещё не отсканирован. Отсканируйте его или повторите печать, если он не напечатался',
      'pack.leaseLost': 'Заказ снят с этого места. Позовите старшего смены',
      'pack.aborting': 'Отменяю сборку…',
      'pack.aborted': 'Сборка отменена. Верните товар на полку',
      'pack.cancelledBeforePrint': 'Заказ отменён. Верните товар на полку и отсканируйте следующий',
      'pack.cancelledAfterPrint': 'Заказ отменён. Снимите стикер и отсканируйте его',
      'pack.cancelConfirmed': 'Стикер отменённого заказа снят',
      'stage.item': 'Товар', 'stage.kiz': 'Код маркировки', 'stage.label': 'Стикер', 'stage.verify': 'Скан стикера',
    },
  },
};

/**
 * Сборка «от задания» (ТЗ 6.3): система сама выбирает заказ по тем же правилам
 * приоритета и говорит, что принести; дальше шаги те же, что «от товара».
 * Собирается из fbsPacking — меняется только начало.
 */
function byTask() {
  const def = JSON.parse(JSON.stringify(fbsPacking));
  def.id = 'fbs-by-task';
  def.version = 1;
  def.initial = 'next_task';
  def.states.next_task = {
    prompt: 'task.finding',
    icon: 'search',
    mode: 'offline-safe',
    invoke: {
      action: 'order.leaseNext',
      input: {},
      timeoutMs: 5000,
      onSuccess: { target: 'await_item', assign: { orderId: 'result.orderId', leaseId: 'result.leaseId', stickerCode: 'result.stickerCode', labelVersion: 'result.labelVersion' } },
      onFailure: 'no_task',
    },
  };
  def.states.no_task = {
    type: 'error',
    prompt: 'task.none',
    icon: 'noOrder',
    commands: ['NEXT_WORKFLOW', 'SUSPEND', 'END_SHIFT', 'LOGOUT'],
    after: { 30000: 'next_task' },
    on: { 'barcode.scanned': { target: 'no_task', signal: 'wrong' } },
  };
  // «Принесите товар»: на экране — что нести; первый экземпляр — обычный шаг add_item.
  def.states.await_item.prompt = 'task.bring';
  def.states.await_item.commands = ['ABORT', 'SUSPEND', 'NEXT_WORKFLOW'];
  // Начальные состояния «от товара» здесь не нужны: из них нет входа.
  for (const name of ['await_product', 'match_order', 'no_order']) delete def.states[name];
  // Отмена до печати и прочие тупики возвращают к следующему заданию, а не к скану товара.
  def.states.cancelled_before_print.on['barcode.scanned'] = { target: 'cancelled_before_print', signal: 'wrong' };
  def.states.cancelled_before_print.after = { 5000: 'next_task' };
  def.states.cancelled_before_print.commands = ['SUSPEND', 'END_SHIFT'];
  def.messages = JSON.parse(JSON.stringify(fbsPacking.messages));
  Object.assign(def.messages.en, { 'task.finding': 'Choosing the next order…', 'task.none': 'No orders to pack. Waiting for new ones…', 'task.bring': 'Bring the items below and scan each one' });
  Object.assign(def.messages.ru, { 'task.finding': 'Выбираю следующий заказ…', 'task.none': 'Заказов для сборки нет. Жду новые…', 'task.bring': 'Принесите товары из списка и отсканируйте каждый' });
  return def;
}

export const fbsByTask = byTask();

// Служебная команда «Другой процесс» доступна в начале процесса «от товара».
fbsPacking.states.await_product.commands.push('NEXT_WORKFLOW');

/**
 * Возвраты (ТЗ 6.7): скан отправления → скан товара и КИЗ → сверка с исходным
 * заказом → состояние товара служебными штрихкодами («годен» / «брак» / «не тот
 * товар») → карантин до решения старшего. Возврат в оборот — только решением
 * старшего с проверкой КИЗ (консоль, «Возвраты»).
 */
export const returnsFlow = {
  id: 'returns',
  version: 1,
  context: { parcel: 'string?', returnId: 'string?', barcode: 'string?', kizId: 'string?' },
  initial: 'await_parcel',
  stages: [
    { id: 'parcel', title: 'stage.parcel', states: ['await_parcel', 'open_return', 'no_parcel'] },
    { id: 'item', title: 'stage.item', states: ['await_item', 'add_item'] },
    { id: 'kiz', title: 'stage.kiz', states: ['await_kiz', 'add_kiz'] },
    { id: 'condition', title: 'stage.condition', states: ['await_condition', 'set_good', 'set_defect', 'set_wrong', 'to_quarantine', 'close_return'] },
  ],
  states: {
    await_parcel: {
      prompt: 'ret.scanParcel', icon: 'label',
      commands: ['NEXT_WORKFLOW', 'SUSPEND', 'END_SHIFT', 'LOGOUT'],
      on: { 'barcode.scanned': [
        { guard: 'scan.isLabel', target: 'open_return', assign: { parcel: 'event.payload.code' } },
        { target: 'await_parcel', signal: 'wrong' },
      ] },
    },
    open_return: {
      prompt: 'ret.finding', icon: 'search', mode: 'offline-safe',
      invoke: { action: 'returns.open', input: { code: 'ctx.parcel' }, timeoutMs: 5000,
        onSuccess: { target: 'await_item', assign: { returnId: 'result.returnId' } },
        onFailure: 'no_parcel' },
    },
    no_parcel: {
      type: 'error', prompt: 'ret.noParcel', icon: 'noOrder', commands: ['NEXT_WORKFLOW', 'SUSPEND'],
      on: { 'barcode.scanned': [
        { guard: 'scan.isLabel', target: 'open_return', assign: { parcel: 'event.payload.code' } },
        { target: 'no_parcel', signal: 'wrong' },
      ] },
    },
    await_item: {
      prompt: 'ret.scanItem', icon: 'product', commands: ['ABORT'],
      on: {
        'barcode.scanned': [
          { guard: 'scan.isProduct', target: 'add_item', assign: { barcode: 'event.payload.code' } },
          { target: 'await_item', signal: 'wrong' },
        ],
        'operator.command:ABORT': 'close_return',
      },
    },
    add_item: {
      prompt: 'pack.checking', icon: 'search',
      invoke: { action: 'returns.item', input: { returnId: 'ctx.returnId', barcode: 'ctx.barcode' }, timeoutMs: 5000,
        onSuccess: [{ guard: 'return.needsKiz', target: 'await_kiz' }, { target: 'await_condition' }],
        onFailure: { target: 'await_item', signal: 'wrong' } },
    },
    await_kiz: {
      prompt: 'pack.scanKiz', icon: 'kiz', commands: ['ABORT'],
      on: {
        'barcode.scanned': [
          { guard: 'kiz.wellFormed', target: 'add_kiz', assign: { kizId: 'event.payload.kizId' } },
          { target: 'await_kiz', signal: 'wrong' },
        ],
        'operator.command:ABORT': 'close_return',
      },
    },
    add_kiz: {
      prompt: 'pack.checkingKiz', icon: 'kiz',
      invoke: { action: 'returns.kiz', input: { returnId: 'ctx.returnId', kizId: 'ctx.kizId' }, timeoutMs: 5000,
        onSuccess: 'await_condition',
        onFailure: { target: 'await_kiz', signal: 'wrong' } },
    },
    await_condition: {
      prompt: 'ret.condition', icon: 'quarantine', commands: ['GOOD', 'DEFECT', 'WRONG_ITEM'],
      on: {
        'operator.command:GOOD': 'set_good',
        'operator.command:DEFECT': 'set_defect',
        'operator.command:WRONG_ITEM': 'set_wrong',
        'barcode.scanned': { target: 'await_condition', signal: 'wrong' },
      },
    },
    set_good: { prompt: 'pack.checking', icon: 'search', invoke: { action: 'returns.good', input: { returnId: 'ctx.returnId' }, onSuccess: 'to_quarantine', onFailure: 'await_condition' } },
    set_defect: { prompt: 'pack.checking', icon: 'search', invoke: { action: 'returns.defect', input: { returnId: 'ctx.returnId' }, onSuccess: 'to_quarantine', onFailure: 'await_condition' } },
    set_wrong: { prompt: 'pack.checking', icon: 'search', invoke: { action: 'returns.wrong', input: { returnId: 'ctx.returnId' }, onSuccess: 'to_quarantine', onFailure: 'await_condition' } },
    to_quarantine: {
      prompt: 'ret.toQuarantine', icon: 'quarantine', commands: ['ABORT'],
      on: {
        'barcode.scanned': [
          { guard: 'scan.isProduct', target: 'add_item', assign: { barcode: 'event.payload.code' } },
          { guard: 'scan.isLabel', target: 'close_return' },
          { target: 'to_quarantine', signal: 'wrong' },
        ],
        'operator.command:ABORT': 'close_return',
      },
    },
    close_return: {
      prompt: 'pack.finishing', icon: 'search',
      invoke: { action: 'returns.close', input: { returnId: 'ctx.returnId' }, onSuccess: 'done', onFailure: 'done' },
    },
    done: { type: 'final', signal: 'done', prompt: 'ret.done' },
  },
  messages: {
    en: {
      'ret.scanParcel': 'Scan the label of the returned parcel', 'ret.finding': 'Finding the order…', 'ret.noParcel': 'No shipped order with this label. Scan another parcel',
      'ret.scanItem': 'Scan an item from the parcel', 'ret.condition': 'Assess the item: scan GOOD, DEFECT or WRONG ITEM',
      'ret.toQuarantine': 'Put the item in quarantine. Scan the next item, or the parcel label to finish',
      'ret.done': 'Return registered', 'stage.parcel': 'Parcel', 'stage.item': 'Item', 'stage.kiz': 'Marking code', 'stage.condition': 'Condition', 'pack.checking': 'Checking…', 'pack.scanKiz': 'Scan the marking code', 'pack.checkingKiz': 'Checking the code…', 'pack.finishing': 'Finishing…',
    },
    ru: {
      'ret.scanParcel': 'Отсканируйте стикер возвращённого отправления', 'ret.finding': 'Ищу заказ…', 'ret.noParcel': 'Отгруженного заказа с этим стикером нет. Отсканируйте другое отправление',
      'ret.scanItem': 'Отсканируйте товар из отправления', 'ret.condition': 'Оцените товар: отсканируйте «Годен», «Брак» или «Не тот товар»',
      'ret.toQuarantine': 'Положите товар в карантин. Отсканируйте следующий товар или стикер отправления, чтобы закончить',
      'ret.done': 'Возврат принят', 'stage.parcel': 'Отправление', 'stage.item': 'Товар', 'stage.kiz': 'Код маркировки', 'stage.condition': 'Состояние', 'pack.checking': 'Проверяю…', 'pack.scanKiz': 'Отсканируйте код маркировки', 'pack.checkingKiz': 'Проверяю код…', 'pack.finishing': 'Завершаю…',
    },
  },
};

export const WORKFLOWS = { [fbsPacking.id]: fbsPacking, [fbsByTask.id]: fbsByTask, [returnsFlow.id]: returnsFlow };
