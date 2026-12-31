package signet

import (
	"context"
	"net/url"
	"os"
	"sort"
	"strings"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/resource"
	semconv "go.opentelemetry.io/otel/semconv/v1.27.0"
)

const (
	attrHostName         = "host.name"
	attrK8sNamespaceName = "k8s.namespace.name"
	attrK8sPodName       = "k8s.pod.name"
	attrK8sNodeName      = "k8s.node.name"
	attrK8sContainerName = "k8s.container.name"

	defaultK8sServiceAccountNamespacePath = "/var/run/secrets/kubernetes.io/serviceaccount/namespace"
)

// k8sServiceAccountNamespacePath is a variable so unit tests can override it.
var k8sServiceAccountNamespacePath = defaultK8sServiceAccountNamespacePath

// detectK8sNamespace reads the mounted Kubernetes ServiceAccount namespace file
// when running inside a Kubernetes pod. Returns "" outside Kubernetes or if unreadable.
func detectK8sNamespace() string {
	return readTrimmedFile(k8sServiceAccountNamespacePath)
}

func readTrimmedFile(path string) string {
	if path == "" {
		return ""
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func parseOtelResourceAttributes(raw string) map[string]string {
	out := make(map[string]string)
	if strings.TrimSpace(raw) == "" {
		return out
	}
	for _, pair := range strings.Split(raw, ",") {
		trimmed := strings.TrimSpace(pair)
		if trimmed == "" {
			continue
		}
		eq := strings.IndexByte(trimmed, '=')
		if eq <= 0 {
			continue
		}
		key := strings.TrimSpace(trimmed[:eq])
		rawVal := strings.TrimSpace(trimmed[eq+1:])
		if key == "" {
			continue
		}
		if decoded, err := url.PathUnescape(rawVal); err == nil {
			out[key] = decoded
		} else {
			out[key] = rawVal
		}
	}
	return out
}

func attributeFromAny(key string, val any) (attribute.KeyValue, bool) {
	switch v := val.(type) {
	case string:
		return attribute.String(key, v), true
	case bool:
		return attribute.Bool(key, v), true
	case int:
		return attribute.Int(key, v), true
	case int64:
		return attribute.Int64(key, v), true
	case float64:
		return attribute.Float64(key, v), true
	default:
		return attribute.KeyValue{}, false
	}
}

// buildResource creates an OTel Resource with standard service identity and
// optional Kubernetes / OTEL_RESOURCE_ATTRIBUTES metadata.
//
// Precedence (highest to lowest):
//  1. Explicit Config fields (ServiceName, InstanceID, Namespace, ...)
//  2. Explicit Config.ResourceAttributes
//  3. Kubernetes downward-API env vars (K8S_NAMESPACE_NAME/POD_NAMESPACE,
//     K8S_POD_NAME/POD_NAME, K8S_NODE_NAME/NODE_NAME, K8S_CONTAINER_NAME/CONTAINER_NAME)
//  4. OTEL_RESOURCE_ATTRIBUTES
//  5. Auto-detected host and in-cluster Kubernetes metadata:
//     - host.name from os.Hostname()
//     - k8s.namespace.name from /var/run/secrets/kubernetes.io/serviceaccount/namespace
//     - k8s.pod.name from os.Hostname() when running inside a K8s pod
func buildResource(cfg Config) (*resource.Resource, error) {
	return buildResourceWithEnv(cfg, os.LookupEnv, k8sServiceAccountNamespacePath)
}

func resourceStringAttr(res *resource.Resource, key string) string {
	if res == nil {
		return ""
	}
	for _, a := range res.Attributes() {
		if string(a.Key) == key {
			return strings.TrimSpace(a.Value.AsString())
		}
	}
	return ""
}

func buildResourceWithEnv(cfg Config, lookup func(string) (string, bool), saNamespacePath string) (*resource.Resource, error) {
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

	merged := make(map[string]attribute.KeyValue)

	// 5. Auto-detected host and in-cluster K8s metadata (lowest priority)
	saNamespace := readTrimmedFile(saNamespacePath)
	inK8s := saNamespace != "" || getEnv("KUBERNETES_SERVICE_HOST") != ""
	if saNamespace != "" {
		merged[attrK8sNamespaceName] = attribute.String(attrK8sNamespaceName, saNamespace)
	}
	if host, err := os.Hostname(); err == nil && strings.TrimSpace(host) != "" {
		trimmedHost := strings.TrimSpace(host)
		merged[attrHostName] = attribute.String(attrHostName, trimmedHost)
		if inK8s {
			merged[attrK8sPodName] = attribute.String(attrK8sPodName, trimmedHost)
		}
	}

	// 4. OTEL_RESOURCE_ATTRIBUTES
	for k, v := range parseOtelResourceAttributes(getEnv("OTEL_RESOURCE_ATTRIBUTES")) {
		merged[k] = attribute.String(k, v)
	}

	// 3. Kubernetes downward-API env vars
	if ns := getEnv("K8S_NAMESPACE_NAME", "POD_NAMESPACE"); ns != "" {
		merged[attrK8sNamespaceName] = attribute.String(attrK8sNamespaceName, ns)
	}
	if pod := getEnv("K8S_POD_NAME", "POD_NAME"); pod != "" {
		merged[attrK8sPodName] = attribute.String(attrK8sPodName, pod)
	}
	if node := getEnv("K8S_NODE_NAME", "NODE_NAME"); node != "" {
		merged[attrK8sNodeName] = attribute.String(attrK8sNodeName, node)
	}
	if container := getEnv("K8S_CONTAINER_NAME", "CONTAINER_NAME"); container != "" {
		merged[attrK8sContainerName] = attribute.String(attrK8sContainerName, container)
	}

	// 2. Explicit ResourceAttributes
	for k, v := range cfg.ResourceAttributes {
		if kv, ok := attributeFromAny(k, v); ok {
			merged[k] = kv
		}
	}

	// 1. Explicit Config fields
	instanceID := strings.TrimSpace(cfg.InstanceID)
	if instanceID == "" {
		instanceID, _ = os.Hostname()
	}
	merged[string(semconv.ServiceNameKey)] = semconv.ServiceName(cfg.ServiceName)
	merged[string(semconv.ServiceInstanceIDKey)] = semconv.ServiceInstanceID(instanceID)
	if cfg.ServiceVersion != "" {
		merged[string(semconv.ServiceVersionKey)] = semconv.ServiceVersion(cfg.ServiceVersion)
	}
	if cfg.Environment != "" {
		merged[string(semconv.DeploymentEnvironmentNameKey)] = semconv.DeploymentEnvironmentName(cfg.Environment)
	}
	if ns := strings.TrimSpace(cfg.Namespace); ns != "" {
		merged[attrK8sNamespaceName] = attribute.String(attrK8sNamespaceName, ns)
	}

	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	attrs := make([]attribute.KeyValue, 0, len(keys))
	for _, k := range keys {
		attrs = append(attrs, merged[k])
	}

	return resource.New(context.Background(),
		resource.WithAttributes(attrs...),
		resource.WithProcessPID(),
		resource.WithTelemetrySDK(), // telemetry.sdk.name/language/version
	)
}
