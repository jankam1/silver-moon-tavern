/**
 * 设定库用到的图标。
 *
 * 官方 icons.tsx 里没有书本类图标，这里补一个，风格与官方一致：
 * 16px 视口、currentColor 单色描边。
 */

/** 摊开的书：设定库入口 */
export const IconBookOutline16 = () => (
  <svg width={16} height={16} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path
      d="M8 3.4C7.3 2.8 6.2 2.4 4.6 2.4H1.4v10.2h3.2c1.2 0 2.3.4 3.4 1.1 1.1-.7 2.2-1.1 3.4-1.1h3.2V2.4H11.4c-1.6 0-2.7.4-3.4 1Z"
      stroke="currentColor"
      strokeWidth={1.2}
      strokeLinejoin="round"
    />
    <path d="M8 3.6v10.1" stroke="currentColor" strokeWidth={1.2} strokeLinecap="round" />
  </svg>
)
