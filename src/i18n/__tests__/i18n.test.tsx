// @vitest-environment jsdom
// @vitest-environment-options {"url": "http://localhost/"}
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { I18nProvider, useI18n } from '..'

function Probe() {
  const { language, setLanguage, t } = useI18n()
  return (
    <div>
      <span data-testid="language">{language}</span>
      <span data-testid="nav">{t('nav.create')}</span>
      <span data-testid="fallback">{t('missing.key', 'fallback text')}</span>
      <button onClick={() => setLanguage('it')}>switch</button>
    </div>
  )
}

afterEach(() => {
  cleanup()
})

describe('i18n foundation', () => {
  it('starts in English and switches to Italian immediately', () => {
    render(
      <I18nProvider>
        <Probe />
      </I18nProvider>,
    )

    expect(screen.getByTestId('language').textContent).toBe('en')
    expect(screen.getByTestId('nav').textContent).toBe('Create')

    fireEvent.click(screen.getByText('switch'))

    expect(screen.getByTestId('language').textContent).toBe('it')
    expect(screen.getByTestId('nav').textContent).toBe('Crea')
    expect(document.documentElement.lang).toBe('it')
  })

  it('falls back to the provided text for an unknown key', () => {
    render(
      <I18nProvider>
        <Probe />
      </I18nProvider>,
    )

    expect(screen.getByTestId('fallback').textContent).toBe('fallback text')
  })
})
