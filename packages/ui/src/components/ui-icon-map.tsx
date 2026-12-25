import {
  LucideActivity,
  LucideAlertTriangle,
  LucideArrowDown,
  LucideArrowLeftRight,
  LucideArrowUp,
  LucideBookmarkMinus,
  LucideBookmarkPlus,
  LucideBug,
  LucideCalendar,
  LucideCamera,
  LucideCheck,
  LucideCheckCircle,
  LucideChevronDown,
  LucideChevronLeft,
  LucideChevronRight,
  LucideChevronsUpDown,
  LucideCircleX,
  LucideCoins,
  LucideCopy,
  LucideCopyCheck,
  LucideCreditCard,
  LucideExternalLink,
  LucideEye,
  LucideEyeOff,
  LucideGauge,
  LucideGem,
  LucideGlobe,
  LucideHammer,
  LucideHandCoins,
  LucideHardDrive,
  LucideHeart,
  LucideImage,
  LucideImport,
  LucideKeyRound,
  LucideLandmark,
  LucideLayoutDashboard,
  LucideLetterText,
  LucideLifeBuoy,
  LucideMoreVertical,
  LucideNetwork,
  LucideNotepadText,
  LucidePanelRight,
  LucidePanelRightClose,
  LucidePencil,
  LucidePieChart,
  LucidePlus,
  type LucideProps,
  LucideReceiptText,
  LucideRefreshCcw,
  LucideRocket,
  LucideSave,
  LucideSearch,
  LucideSettings,
  LucideShield,
  LucideTrash,
  LucideUmbrella,
  LucideUploadCloud,
  LucideWallet2,
  LucideX,
} from 'lucide-react'
import type * as react from 'react'
import type { ForwardRefExoticComponent } from 'react'

type UiIconLucide = ForwardRefExoticComponent<Omit<LucideProps, 'ref'> & react.RefAttributes<SVGSVGElement>>

export type UiIconName =
  | 'activity'
  | 'add'
  | 'airdrop'
  | 'alert'
  | 'arrowDown'
  | 'arrowUp'
  | 'bookmarkAdd'
  | 'bookmarkRemove'
  | 'bug'
  | 'calendar'
  | 'camera'
  | 'check'
  | 'checkCircle'
  | 'chevronDown'
  | 'chevronLeft'
  | 'chevronRight'
  | 'chevronsUpDown'
  | 'circleX'
  | 'coins'
  | 'copy'
  | 'copyCheck'
  | 'creditCard'
  | 'dashboard'
  | 'delete'
  | 'derive'
  | 'edit'
  | 'explorer'
  | 'gauge'
  | 'gem'
  | 'externalLink'
  | 'eyeOff'
  | 'hammer'
  | 'handCoins'
  | 'heart'
  | 'hardware'
  | 'image'
  | 'import'
  | 'key'
  | 'landmark'
  | 'help'
  | 'menu'
  | 'mnemonic'
  | 'more'
  | 'network'
  | 'plus'
  | 'portfolio'
  | 'refresh'
  | 'rocket'
  | 'save'
  | 'search'
  | 'settings'
  | 'shield'
  | 'sidebar'
  | 'sidebarClose'
  | 'swap'
  | 'tools'
  | 'transactions'
  | 'upload'
  | 'wallet'
  | 'watch'
  | 'x'

const uiIconMap = new Map<UiIconName, UiIconLucide>()
  .set('activity', LucideActivity)
  .set('add', LucidePlus)
  .set('airdrop', LucideUmbrella)
  .set('alert', LucideAlertTriangle)
  .set('arrowDown', LucideArrowDown)
  .set('arrowUp', LucideArrowUp)
  .set('bookmarkAdd', LucideBookmarkPlus)
  .set('bookmarkRemove', LucideBookmarkMinus)
  .set('bug', LucideBug)
  .set('calendar', LucideCalendar)
  .set('camera', LucideCamera)
  .set('check', LucideCheck)
  .set('checkCircle', LucideCheckCircle)
  .set('chevronDown', LucideChevronDown)
  .set('chevronLeft', LucideChevronLeft)
  .set('chevronRight', LucideChevronRight)
  .set('chevronsUpDown', LucideChevronsUpDown)
  .set('circleX', LucideCircleX)
  .set('coins', LucideCoins)
  .set('copy', LucideCopy)
  .set('copyCheck', LucideCopyCheck)
  .set('creditCard', LucideCreditCard)
  .set('dashboard', LucideLayoutDashboard)
  .set('delete', LucideTrash)
  .set('derive', LucideLetterText)
  .set('edit', LucidePencil)
  .set('explorer', LucideGlobe)
  .set('gauge', LucideGauge)
  .set('gem', LucideGem)
  .set('externalLink', LucideExternalLink)
  .set('eyeOff', LucideEyeOff)
  .set('hammer', LucideHammer)
  .set('heart', LucideHeart)
  .set('help', LucideLifeBuoy)
  .set('handCoins', LucideHandCoins)
  .set('hardware', LucideHardDrive)
  .set('image', LucideImage)
  .set('import', LucideImport)
  .set('key', LucideKeyRound)
  .set('landmark', LucideLandmark)
  .set('menu', LucideMoreVertical)
  .set('mnemonic', LucideNotepadText)
  .set('more', LucideMoreVertical)
  .set('network', LucideNetwork)
  .set('plus', LucidePlus)
  .set('portfolio', LucidePieChart)
  .set('refresh', LucideRefreshCcw)
  .set('rocket', LucideRocket)
  .set('save', LucideSave)
  .set('sidebar', LucidePanelRight)
  .set('sidebarClose', LucidePanelRightClose)
  .set('search', LucideSearch)
  .set('settings', LucideSettings)
  .set('shield', LucideShield)
  .set('swap', LucideArrowLeftRight)
  .set('tools', LucideHammer)
  .set('transactions', LucideReceiptText)
  .set('upload', LucideUploadCloud)
  .set('wallet', LucideWallet2)
  .set('watch', LucideEye)
  .set('x', LucideX)

export function getIcon(type: UiIconName) {
  if (!uiIconMap.has(type)) {
    throw new Error(`Icon with type ${type} not found`)
  }
  return uiIconMap.get(type) as UiIconLucide
}

export function getIconNames() {
  return Array.from(uiIconMap).map(([name]) => name)
}
