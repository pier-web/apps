package coord

import "sync"

// Hub будит слушателей SSE после записи. Сами события читаются из таблицы
// events, поэтому несколько экземпляров сервера не расходятся: Hub лишь
// сокращает ожидание, а опрос по таймеру страхует от пропущенного пробуждения.
type Hub struct {
	mu   sync.Mutex
	subs map[string]map[chan struct{}]struct{}
}

func NewHub() *Hub { return &Hub{subs: map[string]map[chan struct{}]struct{}{}} }

func (h *Hub) Subscribe(org string) (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	h.mu.Lock()
	if h.subs[org] == nil {
		h.subs[org] = map[chan struct{}]struct{}{}
	}
	h.subs[org][ch] = struct{}{}
	h.mu.Unlock()
	return ch, func() {
		h.mu.Lock()
		delete(h.subs[org], ch)
		h.mu.Unlock()
	}
}

func (h *Hub) Wake(org string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for ch := range h.subs[org] {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}
