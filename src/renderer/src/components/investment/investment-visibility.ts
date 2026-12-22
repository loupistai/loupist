import { createContext, useContext } from 'react'
export const InvestmentVisibility = createContext(true)
export function useInvestmentVisible() {
  return useContext(InvestmentVisibility)
}
