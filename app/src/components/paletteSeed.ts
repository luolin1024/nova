// 命令面板播种判定（T-157）：面板首次打开，或已开时触发热键再次播种，都要换上播种查询——
// 输入重置到该模式前缀（命令模式 `>` / 搜索模式空），等价「重新开始输入」，面板保持开启。
// nonce 由 App 在每次触发热键时 +1；打字等普通重渲染不增 nonce，不得误重置输入。
export const seedDue = (open: boolean, wasOpen: boolean, nonce: number, wasNonce: number): boolean =>
  open && (!wasOpen || nonce !== wasNonce)
