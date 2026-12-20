// 校验 M-Shield 签发的凭证（离线，不调接口）。
//
// 用法：
//   claims, ok := mshield.VerifyToken(token, siteKey, secret, "captcha", "")
//
// 依赖：go get github.com/golang-jwt/jwt/v5
//
// 凭证是一个 HS256 的 JWT，密钥就是控制台给的站点密钥（secret）。
// 人机验证组件的凭证 typ 是 captcha（5 分钟有效、只能用一次）；嵌入式防护盾的通行令牌 typ 是 clearance。
package mshield

import (
	"fmt"
	"net"
	"strings"

	"github.com/golang-jwt/jwt/v5"
)

// IPPrefixOf 返回 IP 的聚合网段：IPv4 取 /24，IPv6 取 /64，和服务端签发令牌时的写法一致。
//
// IPv6 的写法：取前 4 组、去掉每组的前导零、去掉末尾的零组、后面接 ::。
// （服务端按 RFC 5952 压缩，而后 4 组永远是零，所以压掉的一定是从末尾算起的那一串零。）
func IPPrefixOf(ip string) string {
	parsed := net.ParseIP(ip)
	if parsed == nil {
		return ""
	}
	if v4 := parsed.To4(); v4 != nil {
		return fmt.Sprintf("%d.%d.%d.0/24", v4[0], v4[1], v4[2])
	}
	v6 := parsed.To16()
	groups := make([]string, 0, 4)
	for i := 0; i < 4; i++ {
		g := uint(v6[i*2])<<8 | uint(v6[i*2+1])
		groups = append(groups, fmt.Sprintf("%x", g))
	}
	for len(groups) > 0 && groups[len(groups)-1] == "0" {
		groups = groups[:len(groups)-1]
	}
	return strings.Join(groups, ":") + "::/64"
}

// VerifyToken 校验凭证。有效返回凭证内容和 true；无效返回 nil 和 false。
// expectType 填 "captcha" 或 "clearance"。remoteIP 不为空时核对网段。
func VerifyToken(token, siteKey, secret, expectType, remoteIP string) (jwt.MapClaims, bool) {
	if token == "" || len(token) > 4096 || siteKey == "" || secret == "" {
		return nil, false
	}
	parsed, err := jwt.Parse(token, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok || t.Method.Alg() != "HS256" {
			return nil, fmt.Errorf("unexpected signing method %v", t.Header["alg"])
		}
		return []byte(secret), nil
	}, jwt.WithValidMethods([]string{"HS256"}))
	if err != nil || !parsed.Valid { // 签名不对、已过期、格式不对
		return nil, false
	}
	claims, ok := parsed.Claims.(jwt.MapClaims)
	if !ok {
		return nil, false
	}
	if claims["iss"] != "mshield" || claims["typ"] != expectType || claims["sub"] != siteKey {
		return nil, false
	}
	if remoteIP != "" {
		// 令牌绑了网段就必须相等（换了网络就不认）；没绑（签发时防护盾认不出访客 IP，ipf 为空）则不核对。
		if bound, ok := claims["ipf"].(string); ok && bound != "" && bound != IPPrefixOf(remoteIP) {
			return nil, false
		}
	}
	return claims, true
}
