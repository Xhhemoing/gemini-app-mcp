/**
 * Centralized multi-tier DOM selectors for Gemini App (https://gemini.google.com/app).
 * Ordered from most semantic (ARIA / data-test-id) -> Angular custom element -> structural fallback.
 */
export const SELECTORS = {
  // Authentication & human verification gates
  humanVerification: [
    'iframe[src*="recaptcha"]',
    'iframe[src*="hcaptcha"]',
    'iframe[title*="recaptcha" i]',
    "#captcha-form",
    'form[action*="/sorry/"]',
    '[data-test-id="human-verification"]',
  ],
  signInTriggers: [
    'a[href*="accounts.google.com/ServiceLogin"]',
    'a[href*="accounts.google.com/v3/signin"]',
    'a[data-action="sign in" i]',
    'button[aria-label*="Sign in" i]',
    'a[aria-label*="Sign in" i]',
    'a:has-text("Sign in")',
    'button:has-text("Sign in")',
    'a:has-text("登录")',
    'button:has-text("登录")',
  ],
  authenticatedAccount: [
    'a[aria-label*="Google Account" i]',
    'a[aria-label*="Google 账号" i]',
    'button[aria-label*="Google Account" i]',
    'img.gb_O',
    '[data-test-id="account-button"]',
  ],

  // Composer & input controls
  composer: [
    'rich-textarea div.ql-editor[contenteditable="true"]',
    'rich-textarea [contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
    'textarea[aria-label*="prompt" i]',
  ],
  sendButton: [
    'gem-icon-button.send-button.submit button:not([disabled]):not([aria-disabled="true"])',
    'gem-icon-button.send-button:not(.stop) button:not([disabled]):not([aria-disabled="true"])',
    'button.send-button:not([disabled]):not([aria-disabled="true"])',
    'button[aria-label*="Send message" i]:not([disabled]):not([aria-disabled="true"])',
    'button[aria-label*="Send" i]:not([disabled]):not([aria-disabled="true"])',
    'button[aria-label*="发送" i]:not([disabled]):not([aria-disabled="true"])',
    '.send-button-container button:not([disabled]):not([aria-disabled="true"])',
  ],
  stopButton: [
    "gem-icon-button.send-button.stop button",
    'button[aria-label*="Stop generating" i]',
    'button[aria-label*="Stop response" i]',
    'button[aria-label*="Stop" i]:has([data-mat-icon-name="stop"])',
    'button.stop-button',
    '.send-button-container button:has([data-mat-icon-name="stop"])',
    'button[aria-label*="停止" i]',
  ],

  // Composer tools and file uploads
  toolsDrawerButton: [
    'button[aria-label*="Upload & tools" i]',
    'button[aria-label*="上传和工具" i]',
    "simplified-input-menu button",
    '[data-test-id="toolbox-button"]',
    'button[aria-label*="Tools" i]',
    'button[aria-label*="工具" i]',
  ],
  uploadTrigger: [
    'button[aria-label*="Upload & tools" i]',
    'button[aria-label*="上传和工具" i]',
    "simplified-input-menu button",
    'button[aria-label*="Open upload file menu" i]',
    'button[aria-label*="Add files" i]',
    'button[aria-label*="Upload" i]',
    'button[aria-label*="上传" i]',
    'uploader button',
  ],
  uploadLocalMenuItem: [
    '[data-test-id="local-images-files-uploader-button"]',
    'button[aria-label*="Upload files" i]',
    'button:has-text("Upload files")',
    'button:has-text("上传文件")',
    '[role="menuitem"]:has-text("Upload")',
  ],
  uploadFileInput: [
    'uploader > input[type="file"]',
    'input[type="file"]',
  ],
  uploadPreview: [
    "uploader-file-preview",
    ".attachment-preview-wrapper > *",
    ".file-preview",
    '[data-test-id="file-preview"]',
    "cancel-upload-button",
    'uploader-file-preview button[aria-label^="close " i]',
    '.file-preview-container button[aria-label^="close " i]',
    'button[data-test-id="cancel-button"][aria-label*="Remove" i]',
    'button[aria-label*="Remove file" i]',
    'button[aria-label*="移除文件" i]',
  ],
  uploadSpinner: [
    "uploader-file-preview mat-progress-spinner",
    "uploader-file-preview .loading-spinner",
    ".file-preview-container mat-progress-spinner",
    ".file-preview-container .loading-spinner",
    '[data-test-id="upload-spinner"]',
  ],

  // Conversation turns & streaming status
  turnContainer: [
    ".conversation-container",
    '[data-test-id="conversation-turn"]',
  ],
  userQuery: [
    "user-query",
    '[data-test-id="user-query"]',
    ".user-query-container",
  ],
  modelResponse: [
    "model-response",
    '[data-test-id="model-response"]',
    ".model-response-container",
  ],
  responseContent: [
    "message-content .markdown",
    "message-content",
    ".model-response-text",
    ".response-content",
  ],
  responseThoughts: [
    "model-thoughts",
    ".thoughts-container",
    '[data-test-id="model-thoughts"]',
  ],
  responseActions: [
    "message-actions",
    'button[aria-label*="Copy" i]',
    'button[aria-label*="复制" i]',
    '[data-test-id="copy-button"]',
  ],
  responseBusy: [
    "mat-progress-bar",
    '[aria-busy="true"]',
    ".response-pending",
    ".thinking-indicator",
    '[data-test-id="generating-indicator"]',
  ],
  errorBanner: [
    ".mat-mdc-snack-bar-label",
    '[role="alert"]',
    '[data-test-id="error-banner"]',
    ".error-message-banner",
  ],

  // Model switcher
  modelSwitcherTrigger: [
    '[data-test-id="bard-mode-menu-button"]',
    "bard-mode-switcher button",
    "input-area-v2 button.input-area-switch",
    'button[aria-label*="mode picker" i]',
    'button[aria-label*="模式选择器" i]',
    'input-area-v2 button[aria-label*="currently " i]',
    'input-area-v2 button[aria-haspopup="menu"][aria-label*="mode" i]',
    'input-area-v2 button[aria-haspopup="menu"][aria-label*="model" i]',
    'button[aria-haspopup="menu"][aria-label*="Switch model" i]',
  ],
  modelMenuOverlay: [
    ".cdk-overlay-container .mode-menu-panel",
    ".mode-menu-panel",
    'gem-popover:has([data-test-id^="bard-mode-option-"])',
    'gem-popover:has([role="menuitemradio"])',
    '.cdk-overlay-container [role="menu"]',
    '.cdk-overlay-container [role="listbox"]',
    '.popover-menu [role="menu"]',
    ".cdk-overlay-container .mat-mdc-menu-panel",
    ".mat-mdc-menu-panel",
  ],
  modelMenuItem: [
    '[data-test-id^="bard-mode-option-"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    "button.bard-mode-list-button",
    'gem-menu-item[role="menuitemradio"]',
    '.mode-menu-panel [role="menuitem"]',
    '[role="menuitem"]:has([data-test-id="model-name"], .mode-title, .model-title)',
  ],

  // Sidebar & navigation
  sidebarContainer: [
    "bard-sidenav",
    "conversations-list",
    'nav[aria-label*="Recent" i]',
    '[data-test-id="sidebar"]',
  ],
  sidebarToggle: [
    '[data-test-id="side-nav-menu-button"]',
    'button[aria-label*="Main menu" i]',
    'button[aria-label*="主菜单" i]',
    'button[aria-label*="Menu" i]',
  ],
  newChatButton: [
    '[data-test-id="new-chat-button"]',
    'button[aria-label*="New chat" i]',
    'a[aria-label*="New chat" i]',
    'button[aria-label*="发起新对话" i]',
    'button[aria-label*="新对话" i]',
  ],
  conversationItem: [
    'conversations-list [data-test-id="conversation"]',
    'gem-nav-list-item[data-test-id="conversation"]',
    'gem-nav-list-item[data-conversation-id]',
    'bard-sidenav [data-test-id="conversation"]',
    'conversations-list a[href*="/app/"]',
    'bard-sidenav a[href*="/app/"]',
    '[data-test-id="conversation-item"]',
  ],
  conversationTitle: [
    ".conversation-title",
    '[data-test-id="conversation-title"]',
    "h1.conversation-title",
  ],
} as const;

export function combinedSelector(selectors: readonly string[]): string {
  return selectors.join(", ");
}

export const MIC_OR_STOP_LABEL_PATTERN = /\b(stop|microphone|voice|dictate)\b|停止|麦克风|语音/i;
