'use client'

import { createContext, useContext } from 'react'

// The portal layout owns the session refresh; pages consume the same profile.
export const VendorProfileContext = createContext(null)
export const useVendorProfile = () => useContext(VendorProfileContext)
