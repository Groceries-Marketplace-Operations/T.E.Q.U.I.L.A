import { useHoursUi } from './hours-ui';
import { defaultZone, describeTiming, wallClock, type When } from './hours-time';

const zones=[...new Set([defaultZone,'America/Bogota','America/Costa_Rica','America/Lima','America/Santiago','America/Sao_Paulo','UTC',
  ...(typeof Intl.supportedValuesOf==='function'?Intl.supportedValuesOf('timeZone'):['America/Tijuana','America/Cancun','America/Hermosillo','America/Monterrey','America/Mazatlan','America/New_York','Asia/Shanghai'])])];

type Props={
  now:number; value:When; onChange:(value:When)=>void; disabled:boolean;
  scheduleAt:string|null; pending:boolean; errors:string[]; approvalRequired?:boolean; simulation?:boolean;
};
export function HoursTiming({now,value,onChange,disabled,scheduleAt,pending,errors,approvalRequired=true,simulation=false}:Props){
  const {t,locale,lang}=useHoursUi();
  const change=(patch:Partial<When>)=>onChange({...value,...patch});
  const today=wallClock(now,value.zone).date;
  return <fieldset className="hp-timing" disabled={disabled}>
    <legend>{t(simulation?'When should Tequila run this simulation?':'When should Tequila apply these hours?')}</legend>
    <div className="hp-when">
      <label><input type="radio" name="hours-when" checked={!value.later} onChange={()=>change({later:false})}/> {t(approvalRequired?'After approval':'On confirmation')}</label>
      <label><input type="radio" name="hours-when" checked={value.later} onChange={()=>change({later:true})}/> {t('Schedule for later')}</label>
    </div>
    {value.later&&<>
      <div className="hp-clock">
        <label>{t('Execution date')}<input type="date" className="form-input" value={value.date} min={today} lang={lang} onChange={e=>change({date:e.target.value})}/></label>
        <label>{t('Time')}<input type="time" className="form-input" value={value.time} lang={lang} onChange={e=>change({time:e.target.value})}/></label>
        <label>{t('Time zone')}<select className="form-input" value={value.zone} onChange={e=>change({zone:e.target.value})}>
          {zones.map(zone=><option key={zone} value={zone}>{zone.replaceAll('_',' ')}</option>)}
        </select></label>
      </div>
      <p>{t('One execution for the entire file. Permanent hours repeat weekly until replaced. Special dates override only the days entered.')}</p>
      <div aria-live="polite">{errors.length>0?<div className="hours-errors" role="alert">{errors.map((e,i)=><div key={i}>{e}</div>)}</div>:
        pending?<p>{t('Checking the schedule…')}</p>:scheduleAt?<p><strong>{describeTiming(scheduleAt,value.zone,locale)}</strong></p>:null}</div>
    </>}
  </fieldset>;
}
