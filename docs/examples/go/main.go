// 校验 M-Shield 签发的凭证：从命令行读参数做一次校验，方便自己试。
//
//	go run . <token> <siteKey> <secret> [captcha|clearance] [visitorIP]   退出码 0 有效，1 无效
//	go run . --prefixes '["<ip>", ...]'                                  按顺序打印这些 IP 的聚合网段（JSON 数组）
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"mshield-example/mshield"
)

func main() {
	if len(os.Args) == 3 && os.Args[1] == "--prefixes" {
		var ips []string
		if err := json.Unmarshal([]byte(os.Args[2]), &ips); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
		out := make([]string, len(ips))
		for i, ip := range ips {
			out[i] = mshield.IPPrefixOf(ip)
		}
		encoded, _ := json.Marshal(out)
		fmt.Println(string(encoded))
		return
	}
	// go run . --signature <header> <method> <path>   退出码 0 有效
	if len(os.Args) == 5 && os.Args[1] == "--signature" {
		mshield.OriginKeyID = os.Getenv("MSHIELD_ORIGIN_KEY_ID")
		mshield.OriginSecret = os.Getenv("MSHIELD_ORIGIN_SECRET")
		why := mshield.CheckOriginSignature(os.Args[2], os.Args[3], os.Args[4])
		fmt.Println(map[bool]string{true: "OK", false: why}[why == ""])
		if why != "" {
			os.Exit(1)
		}
		return
	}
	if len(os.Args) < 4 {
		fmt.Println("用法: go run . <token> <siteKey> <secret> [captcha|clearance] [visitorIP]")
		os.Exit(2)
	}
	expectType, remoteIP := "captcha", ""
	if len(os.Args) > 4 {
		expectType = os.Args[4]
	}
	if len(os.Args) > 5 {
		remoteIP = os.Args[5]
	}
	claims, ok := mshield.VerifyToken(os.Args[1], os.Args[2], os.Args[3], expectType, remoteIP)
	if !ok {
		fmt.Println("INVALID")
		os.Exit(1)
	}
	fmt.Printf("OK %v\n", claims)
}
