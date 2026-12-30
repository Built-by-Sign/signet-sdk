package logging

import (
	"context"
	"crypto/tls"
	"fmt"
	"time"

	"google.golang.org/grpc/credentials"

	"github.com/built-by-sign/signet-sdk/go/otlp"

	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploggrpc"
	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	"go.opentelemetry.io/otel/sdk/resource"
)

// ProviderConfig holds configuration for the OTel LoggerProvider.
type ProviderConfig struct {
	OTLPEndpoint   string
	OTLPHeaders    map[string]string // nil inherits exporter environment headers; non-nil replaces them
	TLS            *tls.Config
	ExportInterval time.Duration // Batch export interval; 0 defaults to 1s
	MaxBatchSize   int           // Batch size; 0 defaults to min(512, resolved MaxQueueSize)
	MaxQueueSize   int           // Queue size; 0 defaults to 2048
}

// NewLoggerProvider creates an OTel LoggerProvider with an OTLP HTTP or gRPC batch exporter.
func NewLoggerProvider(res *resource.Resource, cfg ProviderConfig) (*sdklog.LoggerProvider, error) {
	provider, _, err := NewLoggerProviderWithConfig(res, cfg)
	return provider, err
}

// NewLoggerProviderWithConfig also returns the resolved configuration on success.
// Defaults and validation are identical to NewLoggerProvider.
func NewLoggerProviderWithConfig(res *resource.Resource, cfg ProviderConfig) (*sdklog.LoggerProvider, ProviderConfig, error) {
	if cfg.ExportInterval == 0 {
		cfg.ExportInterval = time.Second
	}
	if cfg.MaxQueueSize == 0 {
		cfg.MaxQueueSize = 2048
	}
	if cfg.MaxBatchSize == 0 {
		cfg.MaxBatchSize = min(512, cfg.MaxQueueSize)
	}
	if cfg.ExportInterval <= 0 || cfg.MaxBatchSize <= 0 || cfg.MaxQueueSize <= 0 || cfg.MaxBatchSize > cfg.MaxQueueSize {
		return nil, ProviderConfig{}, fmt.Errorf("logging: positive batch settings with MaxBatchSize <= MaxQueueSize are required")
	}

	headers, err := otlp.ResolveHeaders(cfg.OTLPHeaders)
	if err != nil {
		return nil, ProviderConfig{}, err
	}
	cfg.OTLPHeaders = headers

	transport, err := otlp.ResolveTLS(cfg.OTLPEndpoint, cfg.TLS)
	if err != nil {
		return nil, ProviderConfig{}, err
	}

	exporter, err := newExporter(cfg, transport)
	if err != nil {
		return nil, ProviderConfig{}, fmt.Errorf("create OTLP log exporter: %w", err)
	}

	batcher := sdklog.NewBatchProcessor(
		exporter,
		sdklog.WithExportInterval(cfg.ExportInterval),
		sdklog.WithExportMaxBatchSize(cfg.MaxBatchSize),
		sdklog.WithMaxQueueSize(cfg.MaxQueueSize),
	)

	cfg.TLS = transport
	return sdklog.NewLoggerProvider(
		sdklog.WithResource(res),
		sdklog.WithProcessor(batcher),
	), cfg, nil
}

func newExporter(cfg ProviderConfig, transport *tls.Config) (sdklog.Exporter, error) {
	endpoint, err := otlp.ParseEndpoint(cfg.OTLPEndpoint)
	if err != nil {
		return nil, err
	}
	headers := cfg.OTLPHeaders
	if endpoint.HTTP {
		opts := []otlploghttp.Option{
			otlploghttp.WithEndpointURL(cfg.OTLPEndpoint),
			otlploghttp.WithURLPath(endpoint.BasePath + "/v1/logs"),
		}
		if headers != nil {
			opts = append(opts, otlploghttp.WithHeaders(headers))
		}
		if transport == nil {
			opts = append(opts, otlploghttp.WithInsecure())
		} else {
			opts = append(opts, otlploghttp.WithTLSClientConfig(transport))
		}
		return otlploghttp.New(context.Background(), opts...)
	}
	opts := []otlploggrpc.Option{
		otlploggrpc.WithEndpoint(endpoint.Host),
	}
	if headers != nil {
		opts = append(opts, otlploggrpc.WithHeaders(headers))
	}
	if transport == nil {
		opts = append(opts, otlploggrpc.WithInsecure())
	} else {
		opts = append(opts, otlploggrpc.WithTLSCredentials(credentials.NewTLS(transport)))
	}
	return otlploggrpc.New(context.Background(), opts...)
}
