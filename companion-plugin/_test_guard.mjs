// UI 联调测试守卫：禁止默认连到真实 8788 实例（真实数据目录）。
// 测试请用独立端口（如 8790）+ COMPANION_DATA_DIR 临时目录，并通过 COMPANION_URL 指定。
export function assertSafeTestUrl(url) {
  let u
  try { u = new URL(url) } catch { throw new Error('无效测试地址: ' + url) }
  const port = u.port || (u.protocol === 'https:' ? '443' : '80')
  const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
  if (local && port === '8788') {
    throw new Error(
      '拒绝在真实实例 ' + url + ' 上运行测试：请用独立端口（如 8790）+ COMPANION_DATA_DIR 临时目录，并通过 COMPANION_URL 指定。'
    )
  }
}
