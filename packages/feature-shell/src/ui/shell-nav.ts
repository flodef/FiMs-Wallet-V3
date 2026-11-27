const dedicatedFimsPaths = ['/fims/community', '/fims/account', '/fims/swap']

export function isShellNavLinkActive(pathname: string, to: string): boolean {
  if (to === '/fims') {
    return (
      (pathname === '/fims' || pathname.startsWith('/fims/')) &&
      !dedicatedFimsPaths.some((path) => pathname === path || pathname.startsWith(`${path}/`))
    )
  }
  if (to === '/portfolio') {
    return pathname === '/portfolio' || pathname.startsWith('/portfolio/tokens')
  }
  return pathname === to || pathname.startsWith(`${to}/`)
}
