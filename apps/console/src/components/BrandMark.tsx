/**
 * 品牌标：盾牌 + M。和 apps/console/public/logo.svg 是同一份路径。
 *
 * 为什么内联而不是 <img src="/logo.svg">：控制台顶栏和登录卡都是首屏元素，多一次请求就会先闪一下白块；
 * 内联还能跟着父元素的字号和背景直接缩放，不需要按尺寸准备多份位图。
 */
export function BrandMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" role="img" aria-label="M-Shield" focusable="false" style={{ flexShrink: 0, display: 'block' }}>
      <path d="M16 2.2 27.4 6.7v9.6c0 7.4-4.8 12.9-11.4 14.3C9.4 29.2 4.6 23.7 4.6 16.3V6.7Z" fill="#3b6cf6" />
      <path
        d="M10.1 21.8V11.5l5.9 5.7 5.9-5.7v10.3"
        fill="none"
        stroke="#fff"
        strokeWidth={3.1}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
