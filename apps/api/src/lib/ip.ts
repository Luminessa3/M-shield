/**
 * IP 相关的工具函数已经挪到 @mshield/shield-core，控制面和防护盾共用同一份实现。
 * 这里保留转出，免得已有的引用都要改。
 */
export { normalizeIp, ipPrefix, isPrivateIp, normalizeCidr, normalizeAsn } from '@mshield/shield-core';
