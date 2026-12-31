package signet

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/built-by-sign/signet-sdk/go/otlp"
)

// ParsedDSN holds validated connection, authentication, TLS, and signal
// settings extracted from a Signet DSN string.
type ParsedDSN struct {
	OTLPEndpoint   string
	OTLPHeaders    map[string]string
	OTLPTLS        *tls.Config
	Environment    string
	Namespace      string
	MetricsEnabled *bool
	TracingEnabled *bool
	LoggingEnabled *bool
	SampleRatio    *float64
	LogLevel       slog.Leveler
}

// TLSConfigFromPEM builds and validates a *tls.Config from inline PEM content
// (raw PEM, `\n`-escaped single-line PEM, standard base64, or base64url PEM).
// caPEM is required. Supply certPEM and keyPEM together only for mTLS.
func TLSConfigFromPEM(caPEM, certPEM, keyPEM string) (*tls.Config, error) {
	caBytes := decodePEMMaterial(caPEM)
	if len(caBytes) == 0 {
		return nil, errors.New("signet: OTLP CA certificate is required")
	}
	hasCert := strings.TrimSpace(certPEM) != ""
	hasKey := strings.TrimSpace(keyPEM) != ""
	if hasCert != hasKey {
		return nil, errors.New("signet: OTLP TLS cert and key must be supplied together")
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caBytes) {
		return nil, errors.New("signet: OTLP CA contains no valid certificates")
	}
	result := &tls.Config{
		MinVersion: tls.VersionTLS12,
		RootCAs:    pool,
	}
	if hasCert {
		cert, err := tls.X509KeyPair(decodePEMMaterial(certPEM), decodePEMMaterial(keyPEM))
		if err != nil {
			return nil, errors.New("signet: invalid OTLP TLS client certificate or key")
		}
		result.Certificates = []tls.Certificate{cert}
	}
	return result, nil
}

func decodePEMMaterial(raw string) []byte {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil
	}
	if strings.Contains(trimmed, "-----BEGIN ") {
		normalized := strings.ReplaceAll(trimmed, `\r\n`, "\n")
		normalized = strings.ReplaceAll(normalized, `\n`, "\n")
		return []byte(normalized)
	}
	compact := strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, trimmed)
	if compact != "" {
		if decoded, err := base64.StdEncoding.DecodeString(compact); err == nil && strings.Contains(string(decoded), "-----BEGIN ") {
			normalized := strings.ReplaceAll(string(decoded), `\r\n`, "\n")
			normalized = strings.ReplaceAll(normalized, `\n`, "\n")
			return []byte(normalized)
		}
		if decoded, err := base64.RawURLEncoding.DecodeString(compact); err == nil && strings.Contains(string(decoded), "-----BEGIN ") {
			normalized := strings.ReplaceAll(string(decoded), `\r\n`, "\n")
			normalized = strings.ReplaceAll(normalized, `\n`, "\n")
			return []byte(normalized)
		}
		if decoded, err := base64.URLEncoding.DecodeString(compact); err == nil && strings.Contains(string(decoded), "-----BEGIN ") {
			normalized := strings.ReplaceAll(string(decoded), `\r\n`, "\n")
			normalized = strings.ReplaceAll(normalized, `\n`, "\n")
			return []byte(normalized)
		}
	}
	return []byte(trimmed)
}

// ParseDSN parses a Signet DSN connection string into OTLP endpoint, optional
// auth headers, optional TLS settings, and optional signal/environment flags.
//
// Auth rules:
//   - `https://<token>@host` -> `Authorization: Bearer <token>`
//   - `https://<header>:<value>@host` -> `<header>: <value>`
//
// Supported query parameters: `env`, `namespace`, `insecure`, `ca`, `ca_file`,
// `logs`, `metrics`, `traces`, `sample`, `log_level`.
// Errors never include the raw DSN or credential values.
func ParseDSN(raw string) (ParsedDSN, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ParsedDSN{}, errors.New("signet: DSN must not be empty")
	}
	if strings.Contains(trimmed, "#") {
		return ParsedDSN{}, errors.New("signet: DSN must not contain a fragment")
	}

	schemeEnd := strings.Index(trimmed, "://")
	if schemeEnd <= 0 {
		return ParsedDSN{}, errors.New("signet: DSN requires grpc://, grpcs://, http://, or https://")
	}
	scheme := trimmed[:schemeEnd]
	var httpScheme, secure bool
	switch scheme {
	case "grpc":
		httpScheme, secure = false, false
	case "grpcs":
		httpScheme, secure = false, true
	case "http":
		httpScheme, secure = true, false
	case "https":
		httpScheme, secure = true, true
	default:
		return ParsedDSN{}, errors.New("signet: DSN requires grpc://, grpcs://, http://, or https://")
	}

	u, err := url.Parse(trimmed)
	if err != nil {
		return ParsedDSN{}, errors.New("signet: invalid DSN URL")
	}
	if u.Hostname() == "" {
		return ParsedDSN{}, errors.New("signet: DSN requires a host")
	}
	if strings.HasSuffix(u.Host, ":") {
		return ParsedDSN{}, errors.New("signet: DSN has an empty port")
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return ParsedDSN{}, errors.New("signet: invalid DSN port")
		}
	}
	if !httpScheme && u.Path != "" && u.Path != "/" {
		return ParsedDSN{}, errors.New("signet: gRPC DSN must not contain a path")
	}

	basePath := strings.TrimRight(u.Path, "/")
	endpoint := fmt.Sprintf("%s://%s%s", scheme, u.Host, basePath)
	if _, err := otlp.ParseEndpoint(endpoint); err != nil {
		return ParsedDSN{}, err
	}

	out := ParsedDSN{OTLPEndpoint: endpoint}

	if u.User != nil {
		name := u.User.Username()
		val, hasPass := u.User.Password()
		if !hasPass {
			if name == "" {
				return ParsedDSN{}, errors.New("signet: DSN token must not be empty")
			}
			out.OTLPHeaders = map[string]string{"Authorization": "Bearer " + name}
		} else {
			if name == "" || val == "" {
				return ParsedDSN{}, errors.New("signet: DSN auth header name and value must not be empty")
			}
			out.OTLPHeaders = map[string]string{name: val}
		}
		if _, err := otlp.ResolveHeaders(out.OTLPHeaders); err != nil {
			return ParsedDSN{}, err
		}
	}

	q, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return ParsedDSN{}, errors.New("signet: invalid DSN query string")
	}

	allowed := map[string]struct{}{
		"env": {}, "namespace": {}, "insecure": {}, "ca": {}, "ca_file": {},
		"logs": {}, "metrics": {}, "traces": {}, "sample": {}, "log_level": {},
	}
	for key, vals := range q {
		if _, ok := allowed[key]; !ok {
			return ParsedDSN{}, fmt.Errorf("signet: unsupported DSN parameter %q", key)
		}
		if len(vals) > 1 {
			return ParsedDSN{}, fmt.Errorf("signet: duplicate DSN parameter %q", key)
		}
	}

	get := func(k string) string {
		if vals, ok := q[k]; ok && len(vals) > 0 {
			return strings.TrimSpace(vals[0])
		}
		return ""
	}

	out.Environment = get("env")
	out.Namespace = get("namespace")

	insecureVal, err := parseBoolParam(get("insecure"))
	if err != nil {
		return ParsedDSN{}, err
	}
	caVal := get("ca")
	caFileVal := get("ca_file")
	if caVal != "" && caFileVal != "" {
		return ParsedDSN{}, errors.New("signet: DSN ca and ca_file cannot both be set")
	}
	if !secure && (insecureVal != nil || caVal != "" || caFileVal != "") {
		return ParsedDSN{}, errors.New("signet: DSN TLS parameters require https:// or grpcs://")
	}

	if secure {
		if caVal != "" {
			tlsCfg, err := TLSConfigFromPEM(caVal, "", "")
			if err != nil {
				return ParsedDSN{}, err
			}
			if insecureVal != nil && *insecureVal {
				tlsCfg.InsecureSkipVerify = true
			}
			out.OTLPTLS = tlsCfg
		} else if caFileVal != "" {
			tlsCfg, err := TLSConfigFromFiles(caFileVal, "", "")
			if err != nil {
				return ParsedDSN{}, err
			}
			if insecureVal != nil && *insecureVal {
				tlsCfg.InsecureSkipVerify = true
			}
			out.OTLPTLS = tlsCfg
		} else if insecureVal != nil && *insecureVal {
			out.OTLPTLS = &tls.Config{
				MinVersion:         tls.VersionTLS12,
				InsecureSkipVerify: true,
			}
		}
	}

	if out.LoggingEnabled, err = parseBoolParam(get("logs")); err != nil {
		return ParsedDSN{}, err
	}
	if out.MetricsEnabled, err = parseBoolParam(get("metrics")); err != nil {
		return ParsedDSN{}, err
	}
	if out.TracingEnabled, err = parseBoolParam(get("traces")); err != nil {
		return ParsedDSN{}, err
	}
	if rawSample := get("sample"); rawSample != "" {
		f, err := strconv.ParseFloat(rawSample, 64)
		if err != nil {
			return ParsedDSN{}, errors.New("signet: invalid numeric value for DSN sample")
		}
		out.SampleRatio = &f
	}
	if rawLevel := get("log_level"); rawLevel != "" {
		lvl, err := parseLogLevelParam(rawLevel)
		if err != nil {
			return ParsedDSN{}, err
		}
		out.LogLevel = lvl
	}

	return out, nil
}

// ConfigFromEnv builds a Config from Signet / OpenTelemetry environment variables
// (including SIGNET_DSN) merged with optional programmatic overrides.
//
// Explicit non-empty fields on overrides take precedence over environment variables.
// When neither SIGNET_DSN nor OTEL_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT is set,
// signals default to disabled unless explicitly enabled.
func ConfigFromEnv(overrides ...Config) (Config, error) {
	return configFromLookup(os.LookupEnv, overrides...)
}

// InitFromEnv resolves Config via ConfigFromEnv and initializes Signet in one call.
func InitFromEnv(overrides ...Config) (*Signet, error) {
	cfg, err := ConfigFromEnv(overrides...)
	if err != nil {
		return nil, err
	}
	return Init(cfg)
}

func configFromLookup(lookup func(string) (string, bool), overrides ...Config) (Config, error) {
	var ov Config
	if len(overrides) > 0 {
		ov = overrides[0]
	}

	getEnv := func(keys ...string) string {
		for _, k := range keys {
			if v, ok := lookup(k); ok {
				if trimmed := strings.TrimSpace(v); trimmed != "" {
					return trimmed
				}
			}
		}
		return ""
	}

	var parsedDSN *ParsedDSN
	if rawDSN := getEnv("SIGNET_DSN"); rawDSN != "" {
		d, err := ParseDSN(rawDSN)
		if err != nil {
			return Config{}, err
		}
		parsedDSN = &d
	}

	cfg := ov
	if cfg.ServiceName == "" {
		cfg.ServiceName = getEnv("OTEL_SERVICE_NAME", "SIGNET_SERVICE_NAME")
	}
	if cfg.ServiceVersion == "" {
		cfg.ServiceVersion = getEnv("OTEL_SERVICE_VERSION", "SIGNET_SERVICE_VERSION")
	}
	if cfg.InstanceID == "" {
		cfg.InstanceID = getEnv("OTEL_SERVICE_INSTANCE_ID", "POD_NAME")
	}
	if cfg.Environment == "" {
		cfg.Environment = getEnv("OTEL_ENVIRONMENT")
		if cfg.Environment == "" && parsedDSN != nil {
			cfg.Environment = parsedDSN.Environment
		}
		if cfg.Environment == "" {
			cfg.Environment = getEnv("APP_ENV", "NODE_ENV")
		}
	}
	if cfg.Namespace == "" {
		cfg.Namespace = getEnv("K8S_NAMESPACE_NAME", "POD_NAMESPACE")
		if cfg.Namespace == "" && parsedDSN != nil {
			cfg.Namespace = parsedDSN.Namespace
		}
	}
	if cfg.OTLPEndpoint == "" {
		if parsedDSN != nil {
			cfg.OTLPEndpoint = parsedDSN.OTLPEndpoint
		}
		if cfg.OTLPEndpoint == "" {
			cfg.OTLPEndpoint = getEnv("OTEL_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT")
		}
	}

	isSecure := strings.HasPrefix(cfg.OTLPEndpoint, "https://") || strings.HasPrefix(cfg.OTLPEndpoint, "grpcs://")
	if cfg.OTLPTLS == nil && isSecure {
		inlineCA := getEnv("SIGNET_OTLP_CA_CERT")
		inlineCert := getEnv("SIGNET_OTLP_CLIENT_CERT")
		inlineKey := getEnv("SIGNET_OTLP_CLIENT_KEY")
		caFile := getEnv("OTEL_EXPORTER_OTLP_CERTIFICATE")
		certFile := getEnv("OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE")
		keyFile := getEnv("OTEL_EXPORTER_OTLP_CLIENT_KEY")

		envInsecure, err := parseBoolParam(getEnv("SIGNET_OTLP_INSECURE"))
		if err != nil {
			return Config{}, err
		}

		hasEnvCA := inlineCA != "" || caFile != ""
		hasCert := inlineCert != "" || certFile != ""
		hasKey := inlineKey != "" || keyFile != ""
		if hasCert != hasKey {
			return Config{}, errors.New("signet: OTLP TLS client certificate and key must be supplied together")
		}

		var rootCAs *x509.CertPool
		if inlineCA != "" {
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(decodePEMMaterial(inlineCA)) {
				return Config{}, errors.New("signet: OTLP CA contains no valid certificates")
			}
			rootCAs = pool
		} else if caFile != "" {
			pemBytes, err := os.ReadFile(caFile)
			if err != nil {
				return Config{}, fmt.Errorf("signet: read OTLP CA: %w", err)
			}
			pool := x509.NewCertPool()
			if !pool.AppendCertsFromPEM(pemBytes) {
				return Config{}, errors.New("signet: OTLP CA file contains no valid certificates")
			}
			rootCAs = pool
		} else if parsedDSN != nil && parsedDSN.OTLPTLS != nil && parsedDSN.OTLPTLS.RootCAs != nil {
			rootCAs = parsedDSN.OTLPTLS.RootCAs.Clone()
		}

		var clientCerts []tls.Certificate
		if hasCert && hasKey {
			var certBytes, keyBytes []byte
			if inlineCert != "" {
				certBytes = decodePEMMaterial(inlineCert)
			} else {
				var err error
				certBytes, err = os.ReadFile(certFile)
				if err != nil {
					return Config{}, fmt.Errorf("signet: load OTLP client certificate: %w", err)
				}
			}
			if inlineKey != "" {
				keyBytes = decodePEMMaterial(inlineKey)
			} else {
				var err error
				keyBytes, err = os.ReadFile(keyFile)
				if err != nil {
					return Config{}, fmt.Errorf("signet: load OTLP client certificate: %w", err)
				}
			}
			pair, err := tls.X509KeyPair(certBytes, keyBytes)
			if err != nil {
				return Config{}, errors.New("signet: invalid OTLP TLS client certificate or key")
			}
			clientCerts = []tls.Certificate{pair}
		}

		insecureSkip := false
		hasInsecure := false
		if envInsecure != nil {
			insecureSkip = *envInsecure
			hasInsecure = true
		} else if parsedDSN != nil && parsedDSN.OTLPTLS != nil && parsedDSN.OTLPTLS.InsecureSkipVerify {
			insecureSkip = true
			hasInsecure = true
		}

		if hasEnvCA || hasCert || hasInsecure || (parsedDSN != nil && parsedDSN.OTLPTLS != nil) {
			cfg.OTLPTLS = &tls.Config{
				MinVersion:         tls.VersionTLS12,
				RootCAs:            rootCAs,
				Certificates:       clientCerts,
				InsecureSkipVerify: insecureSkip,
			}
		}
	}

	if cfg.OTLPHeaders == nil {
		if apiKey := getEnv("SIGNET_OTLP_API_KEY"); apiKey != "" {
			cfg.OTLPHeaders = map[string]string{"Authorization": "Bearer " + apiKey}
		} else if parsedDSN != nil && parsedDSN.OTLPHeaders != nil {
			copied := make(map[string]string, len(parsedDSN.OTLPHeaders))
			for k, v := range parsedDSN.OTLPHeaders {
				copied[k] = v
			}
			cfg.OTLPHeaders = copied
		}
	}

	defaultEnabled := cfg.OTLPEndpoint != ""

	envMetricsEnabled, err := parseBoolParam(getEnv("SIGNET_METRICS_ENABLED"))
	if err != nil {
		return Config{}, err
	}
	envTracingEnabled, err := parseBoolParam(getEnv("SIGNET_TRACING_ENABLED"))
	if err != nil {
		return Config{}, err
	}
	envLoggingEnabled, err := parseBoolParam(getEnv("SIGNET_LOGGING_ENABLED"))
	if err != nil {
		return Config{}, err
	}

	if !cfg.Metrics.Enabled {
		switch {
		case envMetricsEnabled != nil:
			cfg.Metrics.Enabled = *envMetricsEnabled
		case parsedDSN != nil && parsedDSN.MetricsEnabled != nil:
			cfg.Metrics.Enabled = *parsedDSN.MetricsEnabled
		default:
			cfg.Metrics.Enabled = defaultEnabled || len(cfg.Metrics.Readers) > 0
		}
	}
	if !cfg.Tracing.Enabled {
		switch {
		case envTracingEnabled != nil:
			cfg.Tracing.Enabled = *envTracingEnabled
		case parsedDSN != nil && parsedDSN.TracingEnabled != nil:
			cfg.Tracing.Enabled = *parsedDSN.TracingEnabled
		default:
			cfg.Tracing.Enabled = defaultEnabled
		}
	}
	if !cfg.Logging.Enabled {
		switch {
		case envLoggingEnabled != nil:
			cfg.Logging.Enabled = *envLoggingEnabled
		case parsedDSN != nil && parsedDSN.LoggingEnabled != nil:
			cfg.Logging.Enabled = *parsedDSN.LoggingEnabled
		default:
			cfg.Logging.Enabled = defaultEnabled
		}
	}

	if cfg.Metrics.PushInterval == 0 {
		if rawMs := getEnv("SIGNET_METRICS_PUSH_INTERVAL_MS"); rawMs != "" {
			ms, err := strconv.Atoi(rawMs)
			if err != nil {
				return Config{}, errors.New("signet: invalid numeric value for SIGNET_METRICS_PUSH_INTERVAL_MS")
			}
			cfg.Metrics.PushInterval = time.Duration(ms) * time.Millisecond
		}
	}
	if cfg.Tracing.SampleRatio == nil {
		if rawSample := getEnv("SIGNET_TRACING_SAMPLE_RATIO"); rawSample != "" {
			f, err := strconv.ParseFloat(rawSample, 64)
			if err != nil {
				return Config{}, errors.New("signet: invalid numeric value for SIGNET_TRACING_SAMPLE_RATIO")
			}
			cfg.Tracing.SampleRatio = &f
		} else if parsedDSN != nil && parsedDSN.SampleRatio != nil {
			v := *parsedDSN.SampleRatio
			cfg.Tracing.SampleRatio = &v
		}
	}
	if cfg.Logging.Level == nil {
		if rawLevel := getEnv("SIGNET_LOGGING_LEVEL"); rawLevel != "" {
			lvl, err := parseLogLevelParam(rawLevel)
			if err != nil {
				return Config{}, err
			}
			cfg.Logging.Level = lvl
		} else if parsedDSN != nil && parsedDSN.LogLevel != nil {
			cfg.Logging.Level = parsedDSN.LogLevel
		}
	}

	return cfg, nil
}

func parseBoolParam(raw string) (*bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	switch strings.ToLower(trimmed) {
	case "true", "1", "yes":
		v := true
		return &v, nil
	case "false", "0", "no":
		v := false
		return &v, nil
	default:
		return nil, fmt.Errorf("signet: invalid boolean value %q", raw)
	}
}

func parseLogLevelParam(raw string) (slog.Leveler, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "debug":
		return slog.LevelDebug, nil
	case "info":
		return slog.LevelInfo, nil
	case "warn":
		return slog.LevelWarn, nil
	case "error":
		return slog.LevelError, nil
	default:
		return nil, fmt.Errorf("signet: invalid log level %q", raw)
	}
}
