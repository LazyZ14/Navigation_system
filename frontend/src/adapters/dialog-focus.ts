/** Protect modal keyboard focus while keeping the page's existing state owner. */
export class ModalFocusController {
  private active: HTMLElement | null = null;
  private opener: HTMLElement | null = null;
  private readonly onFocus = (event: FocusEvent) => {
    if (this.active && !this.active.contains(event.target as Node)) this.focusFirst();
  };
  private readonly onKey = (event: KeyboardEvent) => {
    if (!this.active || event.key !== 'Tab') return;
    const controls = this.controls();
    const first = controls[0];
    const last = controls.at(-1);
    if (!first || !last) {
      event.preventDefault(); this.active.focus();
    } else if (event.shiftKey && (document.activeElement === first || !this.active.contains(document.activeElement))) {
      event.preventDefault(); last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !this.active.contains(document.activeElement))) {
      event.preventDefault(); first.focus();
    }
  };

  constructor(private readonly background: HTMLElement) {
    document.addEventListener('focusin', this.onFocus);
    document.addEventListener('keydown', this.onKey);
  }

  private controls(): HTMLElement[] {
    return this.active ? Array.from(this.active.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]'))
      .filter(el => el.tabIndex >= 0 && !el.hasAttribute('disabled') && el.getClientRects().length > 0 && !el.closest('[inert]')) : [];
  }

  private focusFirst(): void { (this.controls()[0] ?? this.active)?.focus(); }

  sync(dialog: HTMLElement | null, initialFocus: HTMLElement, fallback: HTMLElement): void {
    if (dialog === this.active) {
      if (dialog && (!dialog.contains(document.activeElement) ||
        document.activeElement?.hasAttribute('disabled') ||
        (document.activeElement === dialog && this.controls().length > 0))) this.focusFirst();
      return;
    }
    const previous = this.active;
    previous?.setAttribute('aria-hidden', 'true');
    if (dialog) {
      if (!previous) this.opener = document.activeElement as HTMLElement | null;
      this.active = dialog;
      this.background.inert = true;
      dialog.setAttribute('aria-hidden', 'false');
      dialog.tabIndex = -1;
      if (!initialFocus.hasAttribute('disabled')) initialFocus.focus();
      else this.focusFirst();
    } else {
      this.active = null;
      this.background.inert = false;
      const opener = this.opener;
      this.opener = null;
      if (opener?.isConnected && opener.getClientRects().length && !opener.closest('[inert]') && !opener.hasAttribute('disabled')) opener.focus();
      else fallback.focus();
    }
  }

  dispose(): void {
    document.removeEventListener('focusin', this.onFocus);
    document.removeEventListener('keydown', this.onKey);
    this.background.inert = false;
  }
}
