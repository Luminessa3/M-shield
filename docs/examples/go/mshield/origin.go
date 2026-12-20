// 校验防护盾回源时带的签名（Go，net/http 或任何框架都能用）。
//
//	why := mshield.CheckOriginSignature(r.Header.Get("X-Mshield-Signature"), r.Method, r.RequestURI)
//	if why != "" {
//		http.Error(w, "forbidden", http.StatusForbidden)
//		return
//	}
//
// 签名格式：X-Mshield-Signature: v1=<密钥编号>:<Unix 秒>:<HMAC 的十六进制>
// 签名输入：三行文本，用 \n 连接：HTTP 方法（大写）、请求路径（含查询串，不含域名）、签名时间（Unix 秒）。
// 算法：HMAC-SHA256，密钥是控制台给的源站密钥，结果转小写十六进制。时间窗：300 秒。
package mshield

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"strconv"
	"time"
)

// 密钥编号在控制台「源站」页；密钥本身只在创建或轮换时显示一次，从环境变量读。
var OriginKeyID = "key_xxxxxxxxxxxx"
var OriginSecret = ""

var signaturePattern = regexp.MustCompile(`^v1=([A-Za-z0-9_-]{1,64}):(\d{1,12}):([0-9a-f]{64})$`)

// CheckOriginSignature 返回空串表示签名有效；否则返回原因。
// pathWithQuery 是带查询串的请求路径（r.RequestURI），不含域名。
func CheckOriginSignature(header, method, pathWithQuery string) string {
	m := signaturePattern.FindStringSubmatch(header)
	if m == nil || m[1] != OriginKeyID {
		return "bad key"
	}
	ts, err := strconv.ParseInt(m[2], 10, 64)
	if err != nil || abs64(time.Now().Unix()-ts) > 300 {
		return "expired"
	}
	mac := hmac.New(sha256.New, []byte(OriginSecret))
	fmt.Fprintf(mac, "%s\n%s\n%d", method, pathWithQuery, ts)
	expected := hex.EncodeToString(mac.Sum(nil))
	if !hmac.Equal([]byte(expected), []byte(m[3])) {
		return "mismatch"
	}
	return ""
}

func abs64(n int64) int64 {
	if n < 0 {
		return -n
	}
	return n
}
