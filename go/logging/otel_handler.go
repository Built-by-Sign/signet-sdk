package logging

import (
	"context"
	"errors"
	"log/slog"

	"go.opentelemetry.io/contrib/bridges/otelslog"
	otellog "go.opentelemetry.io/otel/log"
)

// OTelHandlerOptions configures an OTel slog bridge handler.
type OTelHandlerOptions struct {
	LoggerProvider otellog.LoggerProvider
	Version        string
	Level          slog.Leveler // nil defaults to slog.LevelInfo
	AddSource      bool
}

// NewOTelHandler creates an slog.Handler backed by otelslog that emits records
// to the supplied LoggerProvider, filtered by opts.Level (defaulting to INFO).
// A nil LoggerProvider panics.
func NewOTelHandler(scopeName string, opts OTelHandlerOptions) slog.Handler {
	if opts.LoggerProvider == nil {
		panic("signet/logging: nil LoggerProvider")
	}
	bridgeOpts := []otelslog.Option{
		otelslog.WithLoggerProvider(opts.LoggerProvider),
		otelslog.WithSource(opts.AddSource),
	}
	if opts.Version != "" {
		bridgeOpts = append(bridgeOpts, otelslog.WithVersion(opts.Version))
	}
	level := opts.Level
	if level == nil {
		level = slog.LevelInfo
	}
	return &levelFilterHandler{
		level: level,
		inner: otelslog.NewHandler(scopeName, bridgeOpts...),
	}
}

type levelFilterHandler struct {
	level slog.Leveler
	inner slog.Handler
}

func (h *levelFilterHandler) Enabled(ctx context.Context, l slog.Level) bool {
	return l >= h.level.Level() && h.inner.Enabled(ctx, l)
}

func (h *levelFilterHandler) Handle(ctx context.Context, r slog.Record) error {
	if r.Level < h.level.Level() {
		return nil
	}
	return h.inner.Handle(ctx, r)
}

func (h *levelFilterHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	if len(attrs) == 0 {
		return h
	}
	return &levelFilterHandler{
		level: h.level,
		inner: h.inner.WithAttrs(resolveAttrs(attrs)),
	}
}

func (h *levelFilterHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	return &levelFilterHandler{
		level: h.level,
		inner: h.inner.WithGroup(name),
	}
}

// MultiHandler fans out log records to all non-nil handlers.
// Bound and per-record LogValuers are resolved once before fan-out so stateful
// valuers are not evaluated multiple times across handlers.
// Returns nil if no non-nil handlers are provided, or the single handler directly
// if only one is non-nil.
func MultiHandler(handlers ...slog.Handler) slog.Handler {
	active := make([]slog.Handler, 0, len(handlers))
	for _, h := range handlers {
		if h != nil {
			active = append(active, h)
		}
	}
	switch len(active) {
	case 0:
		return nil
	case 1:
		return active[0]
	default:
		return &multiHandler{handlers: active}
	}
}

type multiHandler struct {
	handlers []slog.Handler
}

func (m *multiHandler) Enabled(ctx context.Context, l slog.Level) bool {
	for _, h := range m.handlers {
		if h.Enabled(ctx, l) {
			return true
		}
	}
	return false
}

func (m *multiHandler) Handle(ctx context.Context, r slog.Record) error {
	// Resolve per-record LogValuers once before fanning out to multiple handlers.
	resolved := slog.NewRecord(r.Time, r.Level, r.Message, r.PC)
	if n := r.NumAttrs(); n > 0 {
		attrs := make([]slog.Attr, 0, n)
		r.Attrs(func(a slog.Attr) bool {
			attrs = append(attrs, a)
			return true
		})
		resolved.AddAttrs(resolveAttrs(attrs)...)
	}

	var errs []error
	for _, h := range m.handlers {
		if h.Enabled(ctx, r.Level) {
			errs = append(errs, h.Handle(ctx, resolved.Clone()))
		}
	}
	return errors.Join(errs...)
}

func (m *multiHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	if len(attrs) == 0 {
		return m
	}
	resolved := resolveAttrs(attrs)
	next := make([]slog.Handler, len(m.handlers))
	for i, h := range m.handlers {
		next[i] = h.WithAttrs(resolved)
	}
	return &multiHandler{handlers: next}
}

func (m *multiHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return m
	}
	next := make([]slog.Handler, len(m.handlers))
	for i, h := range m.handlers {
		next[i] = h.WithGroup(name)
	}
	return &multiHandler{handlers: next}
}
