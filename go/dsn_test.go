package signet

import (
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"log/slog"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func createTestCertPEM(t *testing.T) (certPEM, keyPEM, certFile, keyFile string) {
	t.Helper()
	server := httptest.NewTLSServer(nil)
	t.Cleanup(server.Close)

	cert := server.TLS.Certificates[0]
	certBytes := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Certificate[0]})
	keyDER, err := x509.MarshalPKCS8PrivateKey(cert.PrivateKey)
	if err != nil {
		t.Fatalf("marshal key: %v", err)
	}
	keyBytes := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER})

	dir := t.TempDir()
	certFile = filepath.Join(dir, "cert.pem")
	keyFile = filepath.Join(dir, "key.pem")
	if err := os.WriteFile(certFile, certBytes, 0o600); err != nil {
		t.Fatalf("write cert: %v", err)
	}
	if err := os.WriteFile(keyFile, keyBytes, 0o600); err != nil {
		t.Fatalf("write key: %v", err)
	}
	return string(certBytes), string(keyBytes), certFile, keyFile
}

func TestParseDSN(t *testing.T) {
	certPEM, _, certFile, _ := createTestCertPEM(t)

	t.Run("public https bearer with system CA", func(t *testing.T) {
		got, err := ParseDSN("https://sk-live-123@otlp.signet.xyz/otlp?env=production&namespace=payments&sample=0.5&log_level=warn")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.OTLPEndpoint != "https://otlp.signet.xyz/otlp" {
			t.Fatalf("endpoint = %q", got.OTLPEndpoint)
		}
		if got.OTLPHeaders["Authorization"] != "Bearer sk-live-123" {
			t.Fatalf("headers = %v", got.OTLPHeaders)
		}
		if got.OTLPTLS != nil {
			t.Fatalf("expected nil OTLPTLS for system CA default, got %+v", got.OTLPTLS)
		}
		if got.Environment != "production" {
			t.Fatalf("env = %q", got.Environment)
		}
		if got.Namespace != "payments" {
			t.Fatalf("namespace = %q", got.Namespace)
		}
		if got.SampleRatio == nil || *got.SampleRatio != 0.5 {
			t.Fatalf("sample = %v", got.SampleRatio)
		}
		if got.LogLevel == nil || got.LogLevel.Level() != slog.LevelWarn {
			t.Fatalf("log_level = %v", got.LogLevel)
		}
	})

	t.Run("internal self-signed https with insecure=1", func(t *testing.T) {
		got, err := ParseDSN("https://sk-internal@10.0.1.5:4318?insecure=1&env=staging")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.OTLPEndpoint != "https://10.0.1.5:4318" {
			t.Fatalf("endpoint = %q", got.OTLPEndpoint)
		}
		if got.OTLPTLS == nil || !got.OTLPTLS.InsecureSkipVerify {
			t.Fatalf("expected InsecureSkipVerify=true, got %+v", got.OTLPTLS)
		}
	})

	t.Run("custom header via header:value@host", func(t *testing.T) {
		got, err := ParseDSN("https://x-api-key:my-secret@otlp.signet.xyz")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.OTLPHeaders["x-api-key"] != "my-secret" {
			t.Fatalf("headers = %v", got.OTLPHeaders)
		}
	})

	t.Run("plaintext agent with logs=0", func(t *testing.T) {
		got, err := ParseDSN("http://127.0.0.1:14318?env=staging&logs=0&metrics=1&traces=1")
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.OTLPEndpoint != "http://127.0.0.1:14318" || got.OTLPHeaders != nil || got.OTLPTLS != nil {
			t.Fatalf("unexpected parsed result: %+v", got)
		}
		if got.LoggingEnabled == nil || *got.LoggingEnabled {
			t.Fatalf("expected logs=false, got %v", got.LoggingEnabled)
		}
		if got.MetricsEnabled == nil || !*got.MetricsEnabled || got.TracingEnabled == nil || !*got.TracingEnabled {
			t.Fatalf("expected metrics/traces true")
		}
	})

	t.Run("inline base64url ca and ca_file", func(t *testing.T) {
		b64url := base64.RawURLEncoding.EncodeToString([]byte(certPEM))
		got, err := ParseDSN("grpcs://tok@collector.internal:4317?ca=" + b64url)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if got.OTLPTLS == nil || got.OTLPTLS.RootCAs == nil {
			t.Fatalf("expected RootCAs to be loaded")
		}

		gotFile, err := ParseDSN("grpcs://tok@collector.internal:4317?ca_file=" + certFile)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if gotFile.OTLPTLS == nil || gotFile.OTLPTLS.RootCAs == nil {
			t.Fatalf("expected RootCAs from ca_file")
		}
	})

	t.Run("rejects invalid DSN without leaking token", func(t *testing.T) {
		_, err := ParseDSN("https://super-secret-token@otlp.signet.xyz?ns=prod")
		if err == nil {
			t.Fatal("expected unsupported parameter error")
		}
		if !strings.Contains(err.Error(), `unsupported DSN parameter "ns"`) {
			t.Fatalf("unexpected error: %v", err)
		}
		if strings.Contains(err.Error(), "super-secret-token") {
			t.Fatalf("error leaked secret token: %v", err)
		}

		if _, err := ParseDSN("http://127.0.0.1:14318?insecure=1"); err == nil {
			t.Fatal("expected TLS param on plaintext to fail")
		}
		if _, err := ParseDSN("grpc://tok@collector:4317/bad/path"); err == nil {
			t.Fatal("expected path on grpc DSN to fail")
		}
	})
}

func TestConfigFromEnvWithDSNAndInlinePEM(t *testing.T) {
	certPEM, keyPEM, _, _ := createTestCertPEM(t)

	lookupFrom := func(m map[string]string) func(string) (string, bool) {
		return func(k string) (string, bool) {
			v, ok := m[k]
			return v, ok
		}
	}

	t.Run("SIGNET_DSN end-to-end with Init", func(t *testing.T) {
		cfg, err := configFromLookup(lookupFrom(map[string]string{
			"SIGNET_DSN": "https://tok-1@10.0.1.5:4318?insecure=1&env=staging&namespace=billing&logs=0",
		}), Config{ServiceName: "go-dsn-svc"})
		if err != nil {
			t.Fatalf("configFromLookup error: %v", err)
		}
		if cfg.OTLPEndpoint != "https://10.0.1.5:4318" || cfg.Environment != "staging" || cfg.Namespace != "billing" {
			t.Fatalf("unexpected cfg: %+v", cfg)
		}
		if cfg.OTLPHeaders["Authorization"] != "Bearer tok-1" {
			t.Fatalf("headers = %v", cfg.OTLPHeaders)
		}
		if cfg.OTLPTLS == nil || !cfg.OTLPTLS.InsecureSkipVerify {
			t.Fatalf("expected InsecureSkipVerify=true")
		}
		if cfg.Logging.Enabled || !cfg.Metrics.Enabled || !cfg.Tracing.Enabled {
			t.Fatalf("unexpected signal toggles: metrics=%v tracing=%v logging=%v",
				cfg.Metrics.Enabled, cfg.Tracing.Enabled, cfg.Logging.Enabled)
		}

		// K8S_NAMESPACE_NAME / POD_NAMESPACE take precedence over DSN namespace
		envWins, err := configFromLookup(lookupFrom(map[string]string{
			"SIGNET_DSN":    "https://tok-1@10.0.1.5:4318?insecure=1&namespace=from-dsn",
			"POD_NAMESPACE": "from-pod-env",
		}), Config{ServiceName: "go-dsn-svc"})
		if err != nil {
			t.Fatalf("configFromLookup error: %v", err)
		}
		if envWins.Namespace != "from-pod-env" {
			t.Fatalf("namespace = %q, want 'from-pod-env'", envWins.Namespace)
		}

		obs, err := Init(cfg)
		if err != nil {
			t.Fatalf("Init with insecure https DSN failed: %v", err)
		}
		_ = obs.Close()
	})

	t.Run("inline escaped PEM and base64 PEM env vars", func(t *testing.T) {
		escapedCert := strings.ReplaceAll(certPEM, "\n", `\n`)
		b64Key := base64.StdEncoding.EncodeToString([]byte(keyPEM))
		cfg, err := configFromLookup(lookupFrom(map[string]string{
			"OTEL_ENDPOINT":          "grpcs://collector.internal:4317",
			"SIGNET_OTLP_CA_CERT":    escapedCert,
			"SIGNET_OTLP_CLIENT_CERT": base64.StdEncoding.EncodeToString([]byte(certPEM)),
			"SIGNET_OTLP_CLIENT_KEY": b64Key,
		}), Config{ServiceName: "inline-pem-svc"})
		if err != nil {
			t.Fatalf("configFromLookup error: %v", err)
		}
		if cfg.OTLPTLS == nil || cfg.OTLPTLS.RootCAs == nil || len(cfg.OTLPTLS.Certificates) != 1 {
			t.Fatalf("expected inline CA + mTLS certs, got %+v", cfg.OTLPTLS)
		}
	})

	t.Run("system CA default with public https DSN passes Init", func(t *testing.T) {
		cfg, err := configFromLookup(lookupFrom(map[string]string{
			"SIGNET_DSN": "https://tok-pub@otlp.signet.xyz?env=production",
		}), Config{ServiceName: "pub-https-svc"})
		if err != nil {
			t.Fatalf("configFromLookup error: %v", err)
		}
		obs, err := Init(cfg)
		if err != nil {
			t.Fatalf("Init with public https DSN failed: %v", err)
		}
		_ = obs.Close()
	})
}
