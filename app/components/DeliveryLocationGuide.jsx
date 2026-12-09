// app/components/DeliveryLocationGuide.jsx
// Guide that opens a moment after a member reaches the shop. It points at the
// delivery-location selector in the "Branch & Department" card, which sits at
// the top right of the shop, so members select or check it before they pick
// items. It shows on every visit, and names the saved location if there is one.
'use client'

import { MapPin } from 'lucide-react'
import Modal from './ui/Modal'
import Button from './ui/Button'

export default function DeliveryLocationGuide({ open, onClose, currentLocation }) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title="Choose your delivery location"
      footer={<Button onClick={onClose}>Got it</Button>}
    >
      <div className="flex items-start gap-3">
        <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-subtle text-brand">
          <MapPin className="h-4 w-4" strokeWidth={2.2} />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-fg">
            Select your delivery location at the top right of this page.
          </p>
          {currentLocation ? (
            <p className="mt-1 text-xs text-muted">
              Saved location: <span className="font-semibold text-fg">{currentLocation}</span>. Change it
              at the top right if this order goes elsewhere.
            </p>
          ) : (
            <p className="mt-1 text-xs text-muted">
              The items and prices in the shop depend on the location you pick.
            </p>
          )}
        </div>
      </div>
    </Modal>
  )
}
