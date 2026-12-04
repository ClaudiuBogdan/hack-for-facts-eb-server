/**
 * Word lists for the subject's given-name guard (personal-data's rule, owner 2026-12-04 in root's question tool:
 * "Add the guard"). Folded ASCII tokens, single words, not personal data on their own.
 *
 * Derivation (personal-data, query q184 on production, 2026-12-04, companies_v2.onrc_published_profiles):
 * - GIVEN: the token in 2nd position of natural-person-form names, used at least 500 times there and at least four
 *   times as often as in 1st position; then removed by hand: familiala, independenta, intreprindere.
 * - NAMES: tokens (letters only, length 3 or more) of natural-person-form names used at least 200 times, and at
 *   least as often there as in eligible legal-person names; then removed by hand: activitate, activitati,
 *   apicultor, apicultura, apis, bufet, diverse, fermier, lucrari, pescuit, produse, independenta.
 *
 * Pinned by sha256 of each list joined with "\n" plus a trailing "\n" (tests/unit/legal/v2-seo.test.ts):
 * GIVEN (223) 2aa0e5d1a7e66c997a932ce34410103301c3f44f25582b8e01bd39b2c39bef7a,
 * NAMES (1285) 5fe0029834755151ccabb06091540b8bad5a5245916ca176106b6132336f3dac. Change them only with personal-data.
 */

const words = (text: string): readonly string[] => text.split(/\s+/u).filter((w) => w !== '');

/** Given names, in personal-data's order. */
export const GIVEN_NAME_TOKENS: readonly string[] = words(`
adela adelina adina adrian adriana alex alexandra alexandru alin alina amalia ana anamaria anca
ancuta andra andrada andrea andreea angela angelica anisoara arpad attila augustin aurel aurelia
aurelian aurica aurora bianca bogdan camelia carmen catalin catalina cezar ciprian claudia
claudiu constanta corina cornel cornelia corneliu cosmin cosmina costel costica crina cristian
cristiana cristina cristinel csaba dana daniel daniela danut darius delia denis denisa diana
doina dorel dorin dorina doru dragos ecaterina eduard elena elisabeta emanuel emil emilia
emilian erika eugen eugenia eva felicia flavius floare floarea florentin florentina florian
florica florin florina francisc gabriel gabriela geanina gelu george georgeta georgian georgiana
ghe gheorghe gina ildiko ileana ioan ioana ion ionel ionela ionut iosif irina istvan iulia
iulian iuliana iuliu janos jozsef lacramioara larisa laura laurentiu lavinia lenuta levente
lidia liliana livia liviu loredana lucia lucian lucica luminita madalin madalina magdalena
manuela marcel marcela margareta maria marian mariana maricica marilena marinel marinela
marioara marius melinda mihaela mihail mihaita mioara mircea mirela monica natalia neculai nelu
nicolae nicoleta nicu niculina nicusor oana octavian otilia ovidiu paraschiva paul paula petrica
petronela petru petruta raluca ramona rares raul razvan remus robert rodica romeo roxana rozalia
ruxandra sebastian sergiu silvia silviu simona sorin sorina stefania stelian tatiana teodor
teodora tiberiu tibor traian valentin valentina valeria valerica valeriu vasile vasilica
veronica victor victoria violeta viorel viorica virgil zoltan zsolt
`);

/** Name words (given names and surnames), in personal-data's order. */
export const NAME_TOKENS: readonly string[] = words(`
ababei abrudan acatrinei achim adalbert adam adela adelin adelina adina adrian adriana agnes
albert alberto albu aldea alecu alexa alexandra alexandrescu alexandrina alexandru alexe alin
alina amalia amariei ambrus ana anamaria anca ancuta anda andr andra andrada andras andrea
andreea andreescu andrei andreia andreica andries andronache andronic aneta angela angelica
anghel anghelescu angheluta anica anisoara anita anna annamaria antal antoaneta antohi anton
antonela antonescu antoneta antonie antonio antoniu anuta apetrei apostol apostu ardelean
ardeleanu arnold aron arpad arsene attila augustin aura aurel aurelia aurelian aurica aurora
avram avramescu axinte baba baciu badea badescu badiu baicu bal bala balaban balaj balan balas
balasa balazs balea balint balla balog balogh baluta ban banciu banica banu bara barabas barbu
barbulescu barna barsan barta bartha beata beatrice bejan bela belu benea benedek beniamin
benone bercea bert bianca bica biris biro birsan blaga blaj boboc boca bodea bogdan bor bora
bordea bordeianu boros bors borza bostan bot bota botea botez botezatu botond bran brasoveanu
bratu brigitta brindusa bucataru bucur bud buda buga bujor buliga bunea burca burcea burlacu
buruiana busuioc buta butnariu butnaru buzatu buzdugan cadar calin calina calinescu calota
camelia campean capatina carmen carol carolina carp casian catalin catalina catana catrina
cazacu cazan cecilia cerasela cercel cernat cernea cezar chelaru chereches chindris chiorean
chira chiriac chirica chirila chirita chiru chis chitu chivu cimpean cimpeanu cioara cioban
ciobanu ciobotaru ciocan ciocoiu ciorba ciornei ciprian cirstea cismaru ciubotariu ciubotaru
ciuca ciurea clara claudia claudiu coca codrea codreanu codrin codrut codruta cojocariu cojocaru
coman comanescu comsa condrea constanta constantin constantina constantinescu corbu corina
cornea cornel cornelia corneliu cosma cosmin cosmina costache costan coste costea costel costica
costin costina costinel covaci covaciu cozma craciun craciunescu cret cretu crina crisan
cristache cristea cristescu cristian cristiana cristina cristinel croitoru cruceru csaba csiki
csilla csongor cuc cucu dacian daiana damian dan dana danaila danci danciu daniel daniela danila
danut daraban darie darius dascalu david deac deaconu deak decebal dediu delia demeter demian
denes denisa diaconescu diaconu diana dicu didina dima dimitrie dina dinca dinescu dinu dionisie
dobos dobra dobre dobrea dobrescu dobrica dobrin dogaru doina doinita domnica domokos dorel
dorian dorica dorin dorina dorinel dorobantu doru dragan draghici dragnea dragoi dragomir dragos
dragota dragu dragusin dragut duca duma dumbrava dumitra dumitrache dumitras dumitrascu
dumitrescu dumitrita dumitriu dumitru dunca duta dutu ecaterina edina edit edith eduard eftimie
elena eleonora elisabeta eliza elvira elvis emanoil emanuel emanuela emeric emese emil emilia
emilian enache endre ene enea enescu enik eniko epure erdei eremia erika erno ervin erzs
erzsebet estera eszter eugen eugenia eugeniu eusebiu eva fabian fanel fanica farcas farkas faur
fazakas fechete feher feier fekete felicia felician feraru ferenc ferencz fieraru filimon filip
filofteia flavia flaviu flavius floare floarea flore florea florenta florentin florentina
florescu florian floriana florica florin florina florinel fodor francisc fratila frincu frunza
fulop furdui gabor gabriel gabriela gabriella gaina gal galan ganea gaspar gavril gavrila
gavrilescu geanina gelu genoveva george georgel georgescu georgeta georgian georgiana georgica
gergely geta geza ghe gheorghe gheorghina gheorghita gheorghiu gherasim gherghe gherghel
gherghina gherman ghinea ghiorghe ghiorghita ghita gianina gica gicu gigel gigi gina giorgiana
giurgiu gliga gligor goga goia gradinaru grama grancea gratian gratiela grecu grigoras grigore
grigorescu grigorie grigoriu grosu groza gruia guta gyongyi gyorgy gyula haiduc hajnal hajnalka
hanganu haralambie hategan herman horatiu horea horia horvath hotea hunor hutanu iacob iancu
ianos iasmina ibolya ichim ifrim iftime ignat ildik ildiko ilea ileana ilie ilies iliescu ilinca
iliuta ilona imola imre ingrid ioan ioana iolanda ion ionascu ionel ionela ionelia ionescu
ionica ionita ionut iordache iordan iorga iosif iosub iovan iren irimia irimie irina irinel
isabela isac ispas istrate istv istvan iuga iulia iulian iuliana iulica iuliu iustin iustina
ivan ivanov ivascu izabela izabella jakab jan janos jean jenica jeno jianu jozsef judit julia
jurca jurj kadar kalman karoly katalin katona kelemen kerekes kinga kis kiss klara kocsis kov
kovacs krisztina lacatus lacatusu lacramioara ladislau lajos lakatos larisa lascu laszlo laura
laurentiu lavinia laza lazar lazarescu lazea lefter lehel lenuta leon leonard leonte leontin
leontina lepadatu letitia levente lia liana lica lidia ligia liliana lingurar lita livia liviu
lixandru loghin lorand loredana lorena lorincz luca lucaci lucaciu luchian lucia lucian luciana
lucica lucretia ludovic luiza lukacs luminita lung lungu lup lupascu lupsa lupu macarie macovei
madalin madalina maftei magda magdalena magdolna maier malina manea manescu manolache manole
manta manuel manuela marcel marcela marchis marcu marcus mardare mares margareta margarit
marginean margit maria marian mariana marica maricel maricica marieta marilena marin marina
marinel marinela marinescu marinica marioara maris marius marta martin marton matache mate
mateescu matei mates mathe matyas maxim mazilu melania melinda melinte mezei miclaus miclea micu
mihaela mihaescu mihai mihaiela mihail mihaila mihailescu mihaita mihalache mihalcea mihali
mihaly mihnea mihoc mihu mihut miklos milea milica militaru mincu minea minodora mioara mirabela
mircea mirea mirel mirela mirica miron miruna mitica mititelu mitrache mitran mitrea mitroi mitu
miu mocan mocanu moga moisa moise moldovan moldoveanu molnar monica monika morar morariu moraru
morosan morosanu mot motoc mugurel muntean munteanu murariu muraru muresan murgu musat mustata
mutu nadia nae nagy nan narcis narcisa nastasa nastase nastasia natalia nde ndor neacsu neag
neagoe neagu neamtu nechifor nechita necula neculae neculai nedelcu nedelea negoita negrea
negrila negru nela nelu nemes nica nichita nicoara nicola nicolae nicolaescu nicolai nicolaie
nicolau nicolescu nicoleta nicu nicula niculae niculai niculescu niculina nicusor nina nistor
nita nitu noemi norbert nos novac nuta nutu oana oancea obreja octavia octavian ofelia olah olar
olariu olaru olga olimpia olimpiu oliver olivia oltean olteanu onea onica oniga onita onofrei
oprea oprescu opris oprisan orban oros orsolya otilia ovidiu pacurar padurariu paduraru padurean
pal palade pana panait panaite pantea pap papp papuc paraschiv paraschiva parvu pasca pascal
pascalau pascu patrascu patricia patru paul paula paulina paun paunescu paval pavel petcu peter
petrache petre petrea petrescu petric petrica petrisor petronel petronela petru petrus petrut
petruta pintea pintilie piroska pirvan pirvu pirvulescu plesa poenaru pop popa popescu popovici
porumb postolache precup preda predescu pricop prodan pruna pruteanu puiu puscas puscasu rada
radoi radu raducan raducanu raducu radulescu radut raduta rafael raicu raileanu raluca ramona
rares rat rata ratiu raul razvan rebeca reka relu remus renata rgy ria richard ristea rita rizea
robert roberta robu rodica roland roman romeo romica romina romulus rosca rostas rosu rotar
rotariu rotaru roxana rozalia ruben rudolf rus rusu ruxandra sabau sabin sabina sabo sabou safta
salagean salajan samoila samson samuel sanda sandel sandor sandru sandu sandulescu sarbu sas
sasu sava savin savu scarlat schiopu scurtu sebastian septimiu serban serbanescu sergiu sever
silaghi silvia silviu sima simina simion simionescu simon simona sinziana sipos sirbu smaranda
soare solomon sonia sorin sorina sorinel spataru spinu spiridon staicu stamate stan stana stanca
stanciu stancu stanescu stanica stanila state stefan stefana stefanescu stefania stefanita stela
stelian steliana stelica steluta stere stinga stirbu stoian stoica stoican stoicescu stroe suciu
surdu susana suteu szab szabo szabolcs szakacs szasz szekely szil szilagyi szilard szl szocs
tache tam tamara tamas tanasa tanase tanasescu tanasie tania tatar tataru tatiana tatu teodor
teodora teodorescu teofil ter terezia theodor tiberiu tiberius tibor tica ticu timea timis
timofte tin tinca tiron tita titi titu titus toader todea todor todoran tofan toma tomescu
tomoiaga torok toth traian traistaru trandafir trif trifan trifu trofin trusca truta tudor
tudora tudorache tudoran tudorel tudorita tudose tugui tunde turcanu turcu tutuianu udrea ungur
ungurean ungureanu ureche urs ursache ursu uta vacaru vaduva vaida valean valeanu valentin
valentina valer valeria valerian valerica valeriu vancea varga vasilache vasile vasilescu
vasilica vasiliu vass veres veronica vesa vicentiu victor victoria victorita vieru vilcu vilmos
vincze vintila violeta viorel viorela viorica virgil virginia virlan visan vitan vizitiu vlad
vladimir vladu vladut vlaicu vlasceanu voda voica voichita voicu voinea vrabie vrinceanu vulpe
zaharia zaharie zamfir zanfir zita zolt zoltan zsef zsigmond zsolt zsuzsanna
`);
