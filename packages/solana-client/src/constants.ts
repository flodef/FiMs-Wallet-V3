import { address } from '@solana/kit'

export const NATIVE_MINT = address('So11111111111111111111111111111111111111112')

// Canonical mainnet stablecoin mints — shared so price, P&L and FiMs pinning
// cannot drift into lookalike or incorrect addresses.
export const MINT_EURC = address('HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr')
export const MINT_USDC = address('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')
export const MINT_USDT = address('Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB')
export const MINT_PYUSD = address('2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo')
export const MINT_USDS = address('USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA')
export const MINT_USDG = address('2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH')
export const SYSTEM_ACCOUNT = address('11111111111111111111111111111111')
export const NATIVE_LOADER = address('NativeLoader1111111111111111111111111111111')
export const BPF_LOADER = address('BPFLoader2111111111111111111111111111111111')
// cspell:ignore Upgradeab
export const BPF_LOADER_UPGRADEABLE = address('BPFLoaderUpgradeab1e11111111111111111111111')
export const TRANSACTION_FEE_LAMPORTS = BigInt(5000)

export { STAKE_PROGRAM_ADDRESS } from '@solana-program/stake'
export { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token'
export { TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022'
