package httpx

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

// OutboundPolicy 安全出网策略：注册期 URL 校验与拨号期地址校验双重拦截
// 回环、云元数据与核心内网网段，防 SSRF 与 DNS 重绑定；支持受控白名单。
type OutboundPolicy struct {
	AllowHosts  []string // 精确主机名或 *.suffix 通配
	AllowCIDRs  []string // 允许的 IP 段（覆盖默认拦截）
	LookupIP    func(host string) ([]net.IP, error)
	DialTimeout time.Duration
}

var blockedPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"), // 含云元数据 169.254.169.254
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("::/128"),
	netip.MustParsePrefix("::1/128"),
	netip.MustParsePrefix("fc00::/7"),
	netip.MustParsePrefix("fe80::/10"),
	netip.MustParsePrefix("ff00::/8"),
}

func (p OutboundPolicy) hostAllowlisted(host string) bool {
	host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if host == "" {
		return false
	}
	for _, raw := range p.AllowHosts {
		rule := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
		if rule == "" {
			continue
		}
		if strings.HasPrefix(rule, "*.") {
			if strings.HasSuffix(host, rule[1:]) && host != rule[2:] {
				return true
			}
			continue
		}
		if host == rule {
			return true
		}
	}
	return false
}

func (p OutboundPolicy) cidrAllowlisted(ip net.IP) bool {
	if len(p.AllowCIDRs) == 0 {
		return false
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	addr = addr.Unmap()
	for _, c := range p.AllowCIDRs {
		prefix, err := netip.ParsePrefix(strings.TrimSpace(c))
		if err != nil {
			continue
		}
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func (p OutboundPolicy) lookup(host string) ([]net.IP, error) {
	if p.LookupIP != nil {
		return p.LookupIP(host)
	}
	addrs, err := net.DefaultResolver.LookupIPAddr(context.Background(), host)
	if err != nil {
		return nil, err
	}
	ips := make([]net.IP, 0, len(addrs))
	for _, a := range addrs {
		ips = append(ips, a.IP)
	}
	return ips, nil
}

// CheckIP 校验目标 IP 是否被策略允许。
func (p OutboundPolicy) CheckIP(ip net.IP) error {
	if ip == nil {
		return errors.New("empty ip")
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return fmt.Errorf("invalid ip %v", ip)
	}
	addr = addr.Unmap()
	if p.cidrAllowlisted(ip) {
		return nil
	}
	for _, prefix := range blockedPrefixes {
		if prefix.Contains(addr) {
			return fmt.Errorf("outbound target %s is blocked by ssrf policy", addr)
		}
	}
	return nil
}

// ValidateURL 注册期 URL 合法性校验：仅 http/https，主机解析到的全部地址均须通过策略。
func (p OutboundPolicy) ValidateURL(raw string) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("invalid url: %w", err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return fmt.Errorf("unsupported url scheme %q", u.Scheme)
	}
	host := u.Hostname()
	if host == "" {
		return errors.New("url host required")
	}
	if p.hostAllowlisted(host) {
		return nil
	}
	if ip := net.ParseIP(host); ip != nil {
		return p.CheckIP(ip)
	}
	ips, err := p.lookup(host)
	if err != nil {
		return fmt.Errorf("resolve host %s: %w", host, err)
	}
	if len(ips) == 0 {
		return fmt.Errorf("host %s resolved to no address", host)
	}
	for _, ip := range ips {
		if err := p.CheckIP(ip); err != nil {
			return err
		}
	}
	return nil
}

// DialContext 拨号期校验：解析并检查全部地址后再连接，拦截 DNS 重绑定。
func (p OutboundPolicy) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	timeout := p.DialTimeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	if p.hostAllowlisted(host) {
		return (&net.Dialer{Timeout: timeout}).DialContext(ctx, network, addr)
	}
	var ips []net.IP
	if ip := net.ParseIP(host); ip != nil {
		ips = []net.IP{ip}
	} else {
		ips, err = p.lookup(host)
		if err != nil {
			return nil, fmt.Errorf("resolve host %s: %w", host, err)
		}
	}
	if len(ips) == 0 {
		return nil, fmt.Errorf("host %s resolved to no address", host)
	}
	for _, ip := range ips {
		if err := p.CheckIP(ip); err != nil {
			return nil, err
		}
	}
	var lastErr error
	for _, ip := range ips {
		control := func(_ string, address string, _ syscall.RawConn) error {
			h, _, splitErr := net.SplitHostPort(address)
			if splitErr != nil {
				return splitErr
			}
			return p.CheckIP(net.ParseIP(h))
		}
		d := &net.Dialer{Timeout: timeout, Control: control}
		conn, err := d.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
		if err == nil {
			return conn, nil
		}
		lastErr = err
	}
	return nil, lastErr
}

// Transport 返回启用防 SSRF 拨号校验的 http.Transport。
func (p OutboundPolicy) Transport() *http.Transport {
	return &http.Transport{
		Proxy:               nil,
		DialContext:         p.DialContext,
		ForceAttemptHTTP2:   true,
		MaxIdleConns:        100,
		IdleConnTimeout:     90 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second,
	}
}

// HTTPClient 返回启用双重出网校验的 HTTP 客户端。
func (p OutboundPolicy) HTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	return &http.Client{Timeout: timeout, Transport: p.Transport()}
}
