// app/components/DeliveryLocationGuide.jsx
// Guide that opens as soon as a member reaches a shop. It points at that
// shop's delivery-location selector, so members select or check it before they
// pick items. It shows on every visit, and names the saved location if there
// is one. The food shop's selector sits at the top right; the exhibition's
// sits above the shelf, so both the hint and the change hint can be set by the
// page that uses the guide. A page can also pass detail={null} to show the
// hint alone, with no saved location and no second line.
'use client'

import { MapPin } from 'lucide-react'
import Modal from './ui/Modal'
import Button from './ui/Button'

export default function DeliveryLocationGuide({
  open,
  onClose,
  currentLocation,
  hint = 'Select your delivery location at the top right of this page.',
  savedHint = 'Change it at the top right if this order goes elsewhere.',
  detail = 'The items and prices in the shop depend on the location you pick.',
}) {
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
          <p className="text-sm font-medium text-fg">{hint}</p>
          {currentLocation ? (
            <p className="mt-1 text-xs text-muted">
              Saved location: <span className="font-semibold text-fg">{currentLocation}</span>. {savedHint}
            </p>
          ) : detail ? (
            <p className="mt-1 text-xs text-muted">{detail}</p>
          ) : null}
        </div>
      </div>
    </Modal>
  )
}
