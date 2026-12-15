-- Sample event terms: major commercial real estate conferences in Canada, for the Events tab.
-- Short forms keep each company's search query short (every active keyword is added to it):
--   Real Estate Forum  Informa Connect's series: Toronto (the national one), Vancouver, Calgary, Edmonton,
--                      Winnipeg, Ottawa, Québec City; "Toronto Real Estate Forum" etc. all match.
--   RealCapital        Toronto conference on public and private capital in Canadian CRE.
--   RealREIT           Toronto conference for Canadian REITs.
--   Apartment Investment Conference   the Canadian Apartment Investment Conference (multi-residential).
--   BOMEX              BOMA Canada's national conference for building owners and managers.
--   ICSC               ICSC@CANADA (retail real estate), Toronto; also matches ICSC's other events.
-- A term that already exists as a keyword is left alone. Delete or pause any of these on the Events tab.
insert into public.keywords (term, kind, topic_group, exclude) values
  ('Real Estate Forum',               'topic', 'event', ''),
  ('RealCapital',                     'topic', 'event', ''),
  ('RealREIT',                        'topic', 'event', ''),
  ('Apartment Investment Conference', 'topic', 'event', ''),
  ('BOMEX',                           'topic', 'event', ''),
  ('ICSC',                            'topic', 'event', '')
on conflict do nothing;
