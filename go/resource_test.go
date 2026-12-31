package signet

import (
	"os"
	"path/filepath"
	"testing"
)

func TestBuildResource(t *testing.T) {
	res, err := buildResourceWithEnv(Config{
		ServiceName:    "test-svc",
		ServiceVersion: "1.2.3",
		InstanceID:     "node-1",
		Environment:    "staging",
	}, func(string) (string, bool) { return "", false }, "")
	if err != nil {
		t.Fatalf("buildResource failed: %v", err)
	}

	found := map[string]string{}
	for _, a := range res.Attributes() {
		found[string(a.Key)] = a.Value.AsString()
	}

	if found["service.name"] != "test-svc" {
		t.Errorf("service.name = %q, want 'test-svc'", found["service.name"])
	}
	if found["service.version"] != "1.2.3" {
		t.Errorf("service.version = %q, want '1.2.3'", found["service.version"])
	}
	if found["service.instance.id"] != "node-1" {
		t.Errorf("service.instance.id = %q, want 'node-1'", found["service.instance.id"])
	}
	if found["deployment.environment.name"] != "staging" {
		t.Errorf("deployment.environment.name = %q, want 'staging'", found["deployment.environment.name"])
	}
	if _, ok := found["deployment.environment"]; ok {
		t.Error("deprecated deployment.environment attribute should not be present")
	}
	if _, ok := found["k8s.namespace.name"]; ok {
		t.Error("k8s.namespace.name should not be set outside Kubernetes")
	}
	if host, _ := os.Hostname(); host != "" && found["host.name"] != host {
		t.Errorf("host.name = %q, want %q", found["host.name"], host)
	}
}

func TestBuildResource_HostNameCanBeOverridden(t *testing.T) {
	lookupFrom := func(m map[string]string) func(string) (string, bool) {
		return func(k string) (string, bool) {
			v, ok := m[k]
			return v, ok
		}
	}

	resEnv, err := buildResourceWithEnv(Config{ServiceName: "svc"}, lookupFrom(map[string]string{
		"OTEL_RESOURCE_ATTRIBUTES": "host.name=from-otel-host",
	}), "")
	if err != nil {
		t.Fatalf("buildResourceWithEnv failed: %v", err)
	}
	if got := resourceStringAttr(resEnv, "host.name"); got != "from-otel-host" {
		t.Errorf("host.name = %q, want 'from-otel-host'", got)
	}

	resExplicit, err := buildResourceWithEnv(Config{
		ServiceName:        "svc",
		ResourceAttributes: map[string]any{"host.name": "explicit-host"},
	}, lookupFrom(map[string]string{
		"OTEL_RESOURCE_ATTRIBUTES": "host.name=from-otel-host",
	}), "")
	if err != nil {
		t.Fatalf("buildResourceWithEnv failed: %v", err)
	}
	if got := resourceStringAttr(resExplicit, "host.name"); got != "explicit-host" {
		t.Errorf("host.name = %q, want 'explicit-host'", got)
	}
}

func TestBuildResource_DefaultHostname(t *testing.T) {
	res, err := buildResourceWithEnv(Config{
		ServiceName: "test-svc",
		// InstanceID left empty — should default to hostname
	}, func(string) (string, bool) { return "", false }, "")
	if err != nil {
		t.Fatalf("buildResource failed: %v", err)
	}

	found := false
	for _, a := range res.Attributes() {
		if string(a.Key) == "service.instance.id" && a.Value.AsString() != "" {
			found = true
		}
	}
	if !found {
		t.Error("service.instance.id should default to hostname when InstanceID is empty")
	}
}

func TestBuildResource_AutoDetectsK8sServiceAccountNamespace(t *testing.T) {
	dir := t.TempDir()
	saFile := filepath.Join(dir, "namespace")
	if err := os.WriteFile(saFile, []byte("signet-prod\n"), 0o600); err != nil {
		t.Fatalf("write sa namespace file: %v", err)
	}

	res, err := buildResourceWithEnv(Config{
		ServiceName: "test-svc",
	}, func(string) (string, bool) { return "", false }, saFile)
	if err != nil {
		t.Fatalf("buildResourceWithEnv failed: %v", err)
	}

	found := map[string]string{}
	for _, a := range res.Attributes() {
		found[string(a.Key)] = a.Value.AsString()
	}

	if found["k8s.namespace.name"] != "signet-prod" {
		t.Errorf("k8s.namespace.name = %q, want 'signet-prod'", found["k8s.namespace.name"])
	}
	host, _ := os.Hostname()
	if host != "" && found["k8s.pod.name"] != host {
		t.Errorf("k8s.pod.name = %q, want %q", found["k8s.pod.name"], host)
	}
}

func TestBuildResource_Precedence(t *testing.T) {
	dir := t.TempDir()
	saFile := filepath.Join(dir, "namespace")
	if err := os.WriteFile(saFile, []byte("from-sa-file\n"), 0o600); err != nil {
		t.Fatalf("write sa namespace file: %v", err)
	}

	lookupFrom := func(m map[string]string) func(string) (string, bool) {
		return func(k string) (string, bool) {
			v, ok := m[k]
			return v, ok
		}
	}

	// OTEL_RESOURCE_ATTRIBUTES overrides SA file
	res1, err := buildResourceWithEnv(Config{ServiceName: "svc"}, lookupFrom(map[string]string{
		"OTEL_RESOURCE_ATTRIBUTES": "k8s.namespace.name=from-otel,cloud.region=ap-sg",
	}), saFile)
	if err != nil {
		t.Fatalf("buildResourceWithEnv failed: %v", err)
	}
	m1 := map[string]string{}
	for _, a := range res1.Attributes() {
		m1[string(a.Key)] = a.Value.AsString()
	}
	if m1["k8s.namespace.name"] != "from-otel" {
		t.Errorf("k8s.namespace.name = %q, want 'from-otel'", m1["k8s.namespace.name"])
	}
	if m1["cloud.region"] != "ap-sg" {
		t.Errorf("cloud.region = %q, want 'ap-sg'", m1["cloud.region"])
	}

	// Downward API overrides OTEL_RESOURCE_ATTRIBUTES, explicit Config.Namespace overrides all
	res2, err := buildResourceWithEnv(Config{
		ServiceName:        "svc",
		Namespace:          "explicit-ns",
		ResourceAttributes: map[string]any{"custom.tier": "api", "k8s.namespace.name": "from-res-attrs"},
	}, lookupFrom(map[string]string{
		"OTEL_RESOURCE_ATTRIBUTES": "k8s.namespace.name=from-otel",
		"POD_NAMESPACE":            "from-downward-api",
		"POD_NAME":                 "svc-pod-1",
		"NODE_NAME":                "node-01",
		"CONTAINER_NAME":           "app",
	}), saFile)
	if err != nil {
		t.Fatalf("buildResourceWithEnv failed: %v", err)
	}
	m2 := map[string]string{}
	for _, a := range res2.Attributes() {
		m2[string(a.Key)] = a.Value.AsString()
	}
	if m2["k8s.namespace.name"] != "explicit-ns" {
		t.Errorf("k8s.namespace.name = %q, want 'explicit-ns'", m2["k8s.namespace.name"])
	}
	if m2["k8s.pod.name"] != "svc-pod-1" {
		t.Errorf("k8s.pod.name = %q, want 'svc-pod-1'", m2["k8s.pod.name"])
	}
	if m2["k8s.node.name"] != "node-01" {
		t.Errorf("k8s.node.name = %q, want 'node-01'", m2["k8s.node.name"])
	}
	if m2["k8s.container.name"] != "app" {
		t.Errorf("k8s.container.name = %q, want 'app'", m2["k8s.container.name"])
	}
	if m2["custom.tier"] != "api" {
		t.Errorf("custom.tier = %q, want 'api'", m2["custom.tier"])
	}
}
