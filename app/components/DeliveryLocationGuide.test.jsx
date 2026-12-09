// app/components/DeliveryLocationGuide.test.jsx
// The shop guide has one job: tell the member where to choose the delivery
// location on every visit, and go away when they say they have read it.

import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import DeliveryLocationGuide from './DeliveryLocationGuide'

describe('DeliveryLocationGuide', () => {
  it('points at the top right of the page', () => {
    render(<DeliveryLocationGuide open onClose={() => {}} />)
    expect(screen.getByRole('dialog', { name: /choose your delivery location/i })).toBeTruthy()
    expect(screen.getByText(/top right of this page/i)).toBeTruthy()
    expect(screen.getByText(/items and prices in the shop depend on the location/i)).toBeTruthy()
  })

  it('shows the saved location and still points at the picker', () => {
    render(<DeliveryLocationGuide open onClose={() => {}} currentLocation="Lagos" />)
    expect(screen.getByText('Lagos')).toBeTruthy()
    expect(screen.getByText(/top right of this page/i)).toBeTruthy()
    expect(screen.getByText(/change it\s+at the top right/i)).toBeTruthy()
  })

  it('takes the hint and change hint of the page that uses it', () => {
    render(
      <DeliveryLocationGuide
        open
        onClose={() => {}}
        currentLocation="Lagos"
        hint="Select your delivery location before you shop."
        savedHint="Change it above if this order goes somewhere else."
        detail="The stands and prices in this shop depend on the location you pick."
      />
    )
    expect(screen.getByText(/before you shop/i)).toBeTruthy()
    expect(screen.getByText(/change it above/i)).toBeTruthy()
    expect(screen.queryByText(/top right/i)).toBeNull()
  })

  it('shows the hint alone when the page turns the detail off', () => {
    render(
      <DeliveryLocationGuide
        open
        onClose={() => {}}
        hint="Select your delivery location before you shop."
        detail={null}
      />
    )
    expect(screen.getByText('Select your delivery location before you shop.')).toBeTruthy()
    expect(screen.queryByText(/saved location/i)).toBeNull()
  })

  it('renders nothing while closed', () => {
    render(<DeliveryLocationGuide open={false} onClose={() => {}} />)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes when the member taps Got it', () => {
    const onClose = vi.fn()
    render(<DeliveryLocationGuide open onClose={onClose} currentLocation="Lagos" />)
    fireEvent.click(screen.getByRole('button', { name: /got it/i }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
