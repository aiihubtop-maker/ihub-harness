// Package configx 各服务共用的本地 YAML 配置加载：深合并 + 环境变量展开。
// 优先级（低→高）：config.yaml < config.{env}.yaml < 环境变量（${VAR} 展开）。
// 与 docs/多环境与配置约定.md 及各服务现有实现一致。
package configx

import (
	"fmt"
	"os"
	"path/filepath"

	"gopkg.in/yaml.v3"
)

// Env 读取 APP_ENV，缺省 local；非法值返回错误，避免误连 prod。
func Env() (string, error) {
	env := os.Getenv("APP_ENV")
	if env == "" {
		env = "local"
	}
	switch env {
	case "local", "dev", "test", "prod":
		return env, nil
	default:
		return "", fmt.Errorf("invalid APP_ENV %q", env)
	}
}

// LoadMerged 深合并 dir 下的配置文件并返回合并后的 map 与当前 env。
// config.yaml 与 config.{env}.yaml 必须存在（与现有服务一致，缺失即失败）。
// 文件内容先做 ${VAR} 环境变量展开，未设置的变量展开为空串
// （依赖未配置即禁用相关能力，与现有服务一致）。
func LoadMerged(dir string) (map[string]any, string, error) {
	env, err := Env()
	if err != nil {
		return nil, "", err
	}
	names := []string{"config.yaml", "config." + env + ".yaml"}
	merged := map[string]any{}
	for _, name := range names {
		if err := mergeFile(merged, filepath.Join(dir, name)); err != nil {
			return nil, "", err
		}
	}
	return merged, env, nil
}

// LoadInto 深合并后解码进 out（结构体，yaml tag 与各服务 Config 一致），返回 env。
func LoadInto(dir string, out any) (string, error) {
	merged, env, err := LoadMerged(dir)
	if err != nil {
		return "", err
	}
	raw, err := yaml.Marshal(merged)
	if err != nil {
		return "", err
	}
	if err := yaml.Unmarshal(raw, out); err != nil {
		return "", err
	}
	return env, nil
}

func mergeFile(dst map[string]any, path string) error {
	raw, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("read %s: %w", filepath.Base(path), err)
	}
	var m map[string]any
	if err := yaml.Unmarshal([]byte(os.ExpandEnv(string(raw))), &m); err != nil {
		return fmt.Errorf("parse %s: %w", filepath.Base(path), err)
	}
	DeepMerge(dst, m)
	return nil
}

// DeepMerge 把 src 深合并进 dst：同名 map 递归合并，其余 src 覆盖 dst。
func DeepMerge(dst, src map[string]any) {
	for k, v := range src {
		if vm, ok := v.(map[string]any); ok {
			if dm, ok := dst[k].(map[string]any); ok {
				DeepMerge(dm, vm)
				continue
			}
		}
		dst[k] = v
	}
}
