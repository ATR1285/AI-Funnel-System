const lead={leadName:'Sample Buyer',serviceInquiry:'Waterfront villa within 30 days',budgetNumeric:2000000,minimumBudget:1000000,timelineDays:30}
const business={businessName:'Sandbox Homes',industry:'Real estate',websiteText:'We offer luxury waterfront villas and private tours.'}
const recovery={leadName:lead.leadName,missedAt:new Date(Date.now()-86400000).toISOString(),verifiedNoShow:true,channel:'email',channelConsent:true,emailConsent:true,ignoreQuietHours:true}
const booking={leadName:lead.leadName,bookingMode:'manual',requestedSlot:'Saturday 11am'}
export const presets:Record<string,object>={
  lead:{...lead,...booking,expectedNextStep:'booking'},
  onboarding:{...business,funnelObjective:'Capture qualified enquiries'},
  website:{websiteUrl:'https://example.com',funnelObjective:'Generate leads'},
  recovery,
  'lead-qualification':lead,'lead-scoring':lead,'business-analysis':business,
  'funnel-strategy':{industry:business.industry,objective:'Book private tours',direction:'inbound',channel:'web_form'},
  'booking-assistant':booking,'no-show-recovery':recovery,
  'conversation-assistant':{leadName:lead.leadName,latestMessage:'Could I schedule a tour?'},
  'follow-up-strategy':{leadName:lead.leadName,stage:'qualified',hoursSinceLastReply:24},
}
export const journeys:Record<string,string[]>={
  onboarding:['business-analysis','funnel-strategy'],
  lead:['lead-qualification','lead-scoring','conversation-assistant','booking-assistant','follow-up-strategy'],
  recovery:['no-show-recovery'],
  website:['website-scraper','business-analysis','business-dna','funnel-strategy']
}
export const label=(s:string)=>s.replace('.test.ts','').replace(/[-_]/g,' ').replace(/^./,v=>v.toUpperCase())
