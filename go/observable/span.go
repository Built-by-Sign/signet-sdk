package observable

import (
	"context"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/trace"
)

// AttrAppErrorCode is the span attribute key used by Signet dashboards and
// Gateway spanmetrics to classify business errors.
const AttrAppErrorCode = "app.error.code"

type recordAppErrorConfig struct {
	markSpanError bool
}

// RecordAppErrorOption configures RecordAppError and RecordSpanAppError.
type RecordAppErrorOption func(*recordAppErrorConfig)

// WithoutSpanErrorStatus tags app.error.code (and records err when non-nil)
// without marking the span status as codes.Error.
func WithoutSpanErrorStatus() RecordAppErrorOption {
	return func(cfg *recordAppErrorConfig) {
		cfg.markSpanError = false
	}
}

// Span wraps trace.Span so End can record an error in one call.
//
// All other trace.Span methods (SetAttributes, AddEvent, ...) are promoted from
// the embedded span.
//
// Note: because End's signature differs from trace.Span.End, Span does NOT
// implement trace.Span — pass the embedded .Span where a trace.Span is required.
// Likewise, to end without an error (options only), call span.Span.End(opts...);
// span.End() with no error argument does not compile.
type Span struct{ trace.Span }

// Start begins a span and returns it wrapped for one-line error-aware End.
// Pair End with a named return value:
//
//	func F(ctx context.Context) (err error) {
//	    ctx, span := observable.Start(ctx, tracer, "biz.F")
//	    defer func() { span.End(err) }()
//	    span.SetAttributes(attribute.String("id", id)) // high-card detail OK on spans
//	    // ...
//	}
func Start(ctx context.Context, tracer trace.Tracer, name string, opts ...trace.SpanStartOption) (context.Context, Span) {
	ctx, span := tracer.Start(ctx, name, opts...)
	return ctx, Span{span}
}

// End finishes the span. When err is non-nil it records the error and sets the
// span status to Error; otherwise it just ends the span.
func (s Span) End(err error, opts ...trace.SpanEndOption) {
	endSpan(s.Span, err, opts...)
}

// RecordAppError attaches Signet's app.error.code attribute to the span so
// Signet dashboards can filter errors by business error code. When err is
// non-nil, it also records err as an exception. By default it marks the span
// status as codes.Error; pass WithoutSpanErrorStatus() to suppress that.
func (s Span) RecordAppError(code string, err error, opts ...RecordAppErrorOption) {
	RecordSpanAppError(s.Span, code, err, opts...)
}

// RecordAppError attaches Signet's app.error.code attribute to the active span
// in ctx so Signet dashboards can filter errors by business error code. When err
// is non-nil, it also records err as an exception. By default it marks the span
// status as codes.Error; pass WithoutSpanErrorStatus() to suppress that.
func RecordAppError(ctx context.Context, code string, err error, opts ...RecordAppErrorOption) {
	if ctx == nil {
		return
	}
	RecordSpanAppError(trace.SpanFromContext(ctx), code, err, opts...)
}

// RecordSpanAppError attaches Signet's app.error.code attribute to span.
// See RecordAppError for full semantics.
func RecordSpanAppError(span trace.Span, code string, err error, opts ...RecordAppErrorOption) {
	if span == nil || !span.IsRecording() {
		return
	}
	cfg := recordAppErrorConfig{markSpanError: true}
	for _, opt := range opts {
		if opt != nil {
			opt(&cfg)
		}
	}
	if code != "" {
		span.SetAttributes(attribute.String(AttrAppErrorCode, code))
	}
	if err != nil {
		span.RecordError(err)
		if cfg.markSpanError {
			span.SetStatus(codes.Error, err.Error())
		}
	} else if cfg.markSpanError && code != "" {
		span.SetStatus(codes.Error, code)
	}
}

// EndSpan ends a raw trace.Span (e.g. one from tracer.Start directly),
// recording err as the span's error/status when non-nil:
//
//	ctx, span := tracer.Start(ctx, "biz.F")
//	defer func() { observable.EndSpan(span, err) }()
func EndSpan(span trace.Span, err error, opts ...trace.SpanEndOption) {
	endSpan(span, err, opts...)
}

func endSpan(span trace.Span, err error, opts ...trace.SpanEndOption) {
	if err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, err.Error())
	}
	span.End(opts...)
}
